import { Capacitor, registerPlugin } from "@capacitor/core";
import { CHAT_FILE_MAX_BYTES } from "./messaging/files";

/**
 * Share-sheet intake for Norfold.
 *
 * The Android activity accepts ACTION_SEND / ACTION_SEND_MULTIPLE and copies
 * the bytes into the app cache while the sender's transient grant is live. This
 * module is the only JS reader of that copy: it never sees a content URI, never
 * sees a filesystem path, and never asks native for a file it did not first
 * claim with a token.
 *
 * Platform split:
 * - Android pulls one claimed item in 512 KiB chunks through
 *   `NorfoldShareTarget.readSharedItem` and rebuilds an ordinary `File`, which
 *   is what the composer's existing attach path already accepts.
 * - Everywhere else sharing into Norfold is not a thing: `pendingShare()`
 *   resolves `null`, `discardShare()` is a no-op, and `consumeShare()` fails
 *   with `UNSUPPORTED` rather than pretending.
 *
 * Import is side-effect free: no Capacitor plugin is registered and no bridge
 * call is made until a person actually lands a share or the app asks.
 */

export const SHARE_TARGET_PLUGIN = "NorfoldShareTarget";

/** One bridge string per chunk; mirrors the native reader's limit. */
export const SHARE_ITEM_CHUNK_BYTES = 512 * 1024;

/** The chat file lane's ceiling, enforced again here before any read. */
export const SHARE_MAX_ITEM_BYTES = CHAT_FILE_MAX_BYTES;
export const SHARE_MAX_ITEMS = 10;
export const SHARE_MAX_TOTAL_BYTES = 2 * SHARE_MAX_ITEM_BYTES;

const SHARE_TOKEN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_REFUSALS = 32;

/** Stable native refusal codes. The text a reader sees is chosen here. */
export type ShareRefusalReason =
  | "too_large"
  | "limit"
  | "empty"
  | "refused_type"
  | "unreadable"
  | "unsupported"
  | (string & {});

export interface SharedItem {
  /** Position in the accepted list; the same index the native reader takes. */
  index: number;
  name: string;
  mime: string;
  size: number;
}

export interface ShareRefusal {
  name: string;
  reason: ShareRefusalReason;
}

/** What crosses the bridge: a token, names, types, sizes, a caption. */
export interface SharePreview {
  token: string;
  text: string;
  items: SharedItem[];
  refused: ShareRefusal[];
}

export type ShareTargetCode = "UNSUPPORTED" | "INVALID_SHARE";

export class ShareTargetError extends Error {
  readonly code: ShareTargetCode;

  constructor(code: ShareTargetCode, message: string) {
    super(message);
    this.name = "ShareTargetError";
    this.code = code;
  }
}

/** Fixed copy per refusal code; a dynamic name never becomes the message. */
const REFUSAL_TEXT: Record<string, string> = {
  too_large: "Larger than 20 MB",
  limit: "More files than one share accepts",
  empty: "Empty file",
  refused_type: "This file type can't be sent",
  unreadable: "Couldn't read this file",
  unsupported: "Not a receivable file",
};

export function shareRefusalText(reason: ShareRefusalReason): string {
  return REFUSAL_TEXT[reason] ?? "Couldn't add this file";
}

interface NativeShareBridge {
  pending(): Promise<{ pending?: boolean; share?: unknown } | null>;
  consume(options: { token: string }): Promise<{ share?: unknown } | null>;
  discard(options: { token: string }): Promise<{ discarded?: boolean } | null>;
  readSharedItem(options: {
    token: string;
    index: number;
    offset: number;
    length: number;
  }): Promise<{ base64?: string; nextOffset?: number; size?: number } | null>;
  addListener(
    event: "shareReceived",
    listener: (event: unknown) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

let registered: NativeShareBridge | null = null;

/**
 * Lazy registration, matching the export service: importing this module (or
 * rendering a screen that never shares) must not touch the Capacitor plugin.
 */
function nativeBridge(): NativeShareBridge | null {
  if (registered) return registered;
  try {
    if (typeof Capacitor.isNativePlatform !== "function" || !Capacitor.isNativePlatform()) return null;
    if (typeof Capacitor.getPlatform !== "function" || Capacitor.getPlatform() !== "android") return null;
    if (typeof Capacitor.isPluginAvailable === "function"
      && !Capacitor.isPluginAvailable(SHARE_TARGET_PLUGIN)) return null;
    const bridge = registerPlugin<NativeShareBridge>(SHARE_TARGET_PLUGIN);
    // A bridge without the real methods (an older APK, or a test double) must
    // read as unsupported now, not as an exception when a share arrives.
    if (typeof bridge.pending !== "function" || typeof bridge.consume !== "function"
      || typeof bridge.discard !== "function" || typeof bridge.readSharedItem !== "function") {
      return null;
    }
    registered = bridge;
    return registered;
  } catch {
    return null;
  }
}

/** True on an Android build that ships the share receiver. */
export function shareTargetSupported(): boolean {
  return nativeBridge() !== null;
}

/**
 * The newest unclaimed share, or null. Called on app start (a cold-start share
 * was staged before JS existed) and again when an account becomes available.
 * A bridge that is missing or refuses is treated as "nothing pending": this
 * function never throws into a render.
 */
export async function pendingShare(): Promise<SharePreview | null> {
  const native = nativeBridge();
  if (!native) return null;
  try {
    const result = await native.pending();
    return parseShare(result?.share);
  } catch {
    return null;
  }
}

/**
 * Claims one share for a conversation. The payload is returned once; the
 * staged bytes stay until `discardShare`, because the caller still has to read
 * them.
 */
export async function consumeShare(token: string): Promise<SharePreview> {
  const native = nativeBridge();
  if (!native) throw new ShareTargetError("UNSUPPORTED", "Sharing into Norfold is available on Android only.");
  if (!SHARE_TOKEN.test(token)) throw new ShareTargetError("INVALID_SHARE", "That share is no longer available.");
  let result: { share?: unknown } | null;
  try {
    result = await native.consume({ token });
  } catch {
    throw new ShareTargetError("INVALID_SHARE", "That share is no longer available.");
  }
  const share = parseShare(result?.share);
  if (!share || share.token !== token) {
    throw new ShareTargetError("INVALID_SHARE", "That share is no longer available.");
  }
  return share;
}

/** Drops a share and every staged byte it owned. Safe to call twice. */
export async function discardShare(token: string): Promise<void> {
  const native = nativeBridge();
  if (!native || !SHARE_TOKEN.test(token)) return;
  try {
    await native.discard({ token });
  } catch {
    // Native may have already dropped it (process death, sweep, repeat).
  }
}

/** Live arrivals while the app is running. Returns a no-op unsubscribe on web. */
export async function onShareReceived(
  listener: (preview: SharePreview) => void,
): Promise<() => void> {
  const native = nativeBridge();
  if (!native || typeof native.addListener !== "function") return () => undefined;
  try {
    const handle = await native.addListener("shareReceived", (event) => {
      const share = parseShare(event);
      if (share) listener(share);
    });
    return () => {
      void handle.remove();
    };
  } catch {
    return () => undefined;
  }
}

/**
 * One conversation's handoff. The sheet names the destination; the composer
 * claims the files when it mounts (a cold-start share) or as soon as the
 * destination is announced (a thread that is already mounted), so the attach
 * pipeline runs in the place that owns it and the bytes are read exactly once.
 */
let handoff: { token: string; conversationId: string } | null = null;

/** Live subscribers waiting for a destination announcement. */
const handoffListeners = new Set<(conversationId: string) => void>();

/**
 * Notified after `handOffShare` records a destination, so a composer that is
 * already mounted can claim the share without remounting. The callback is a
 * hint, not a consumer: `takePendingShareFor` still owns the bytes and still
 * returns `[]` to a second caller. Each subscription gets its own set entry, so
 * unsubscribing removes exactly that subscription and is safe to repeat.
 */
export function subscribeShareHandoff(listener: (conversationId: string) => void): () => void {
  if (typeof listener !== "function") return () => undefined;
  const entry = (conversationId: string) => listener(conversationId);
  handoffListeners.add(entry);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    handoffListeners.delete(entry);
  };
}

/** Records a destination without consuming anything. Returns false when invalid. */
export function handOffShare(token: string, conversationId: string): boolean {
  if (!SHARE_TOKEN.test(token)) return false;
  if (typeof conversationId !== "string" || conversationId.trim() === "") return false;
  const destination = conversationId.trim();
  handoff = { token, conversationId: destination };
  // Iterate a copy so a listener may unsubscribe mid-notification without
  // skipping the rest; a throwing listener must not break the caller either.
  for (const listener of [...handoffListeners]) {
    try { listener(destination); } catch { /* one subscriber's failure is its own */ }
  }
  return true;
}

/** True while a share is waiting for this conversation's composer. */
export function hasHandoffShareFor(conversationId: string): boolean {
  return handoff !== null && handoff.conversationId === conversationId;
}

/**
 * The staged files for one conversation, once. Returns `[]` when there is no
 * handoff for this conversation or it was already taken, so a composer that
 * mounts twice cannot attach the same share twice. The native copy is released
 * on every path: the composer now owns ordinary in-memory `File` objects.
 */
export async function takePendingShareFor(conversationId: string): Promise<File[]> {
  const pending = handoff;
  if (!pending || pending.conversationId !== conversationId) return [];
  handoff = null;
  const native = nativeBridge();
  if (!native) return [];
  let claimed = false;
  try {
    const share = await consumeShare(pending.token);
    claimed = true;
    const staged: File[] = [];
    // One item at a time: the peak is one base64 chunk, never the whole share.
    for (const item of share.items) staged.push(await readItem(native, share.token, item));
    return staged;
  } catch {
    return [];
  } finally {
    // Release the bytes only once this call owns them. A failed claim leaves
    // the tree intact so `pendingShare()` can offer it again instead of
    // silently deleting an undelivered share.
    if (claimed) await discardShare(pending.token);
  }
}

/**
 * A canonical link staged for one conversation's composer by the in-app share
 * sheet. This is deliberately separate from the Android file handoff above:
 * nothing native is claimed and no bytes are read.
 *
 * It is a single slot, not a queue. A newer share replaces an unclaimed older
 * one, and a claim clears the slot before returning, so a composer that mounts
 * twice or a second reader cannot replay the same link. The destination is
 * part of the slot, so a link staged for one conversation is never handed to
 * another person's composer.
 */
let textHandoff: { conversationId: string; text: string } | null = null;

/** Live subscribers waiting for a staged link to be announced. */
const textHandoffListeners = new Set<(conversationId: string) => void>();

/**
 * Notified after `handOffText` records a destination, so a composer that is
 * already mounted can claim the link without remounting. The callback is a
 * hint, not a consumer: `takePendingTextFor` still owns the link and still
 * returns `null` to a second caller. Each subscription gets its own set entry,
 * so unsubscribing removes exactly that subscription and is safe to repeat.
 */
export function subscribeTextHandoff(listener: (conversationId: string) => void): () => void {
  if (typeof listener !== "function") return () => undefined;
  const entry = (conversationId: string) => listener(conversationId);
  textHandoffListeners.add(entry);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    textHandoffListeners.delete(entry);
  };
}

/** Records a link for a destination without claiming it. Returns false when invalid. */
export function handOffText(conversationId: string, text: string): boolean {
  if (typeof conversationId !== "string" || conversationId.trim() === "") return false;
  if (typeof text !== "string" || text.trim() === "") return false;
  const destination = conversationId.trim();
  textHandoff = { conversationId: destination, text };
  // Iterate a copy so a listener may unsubscribe mid-notification without
  // skipping the rest; a throwing listener must not break the caller either.
  for (const listener of [...textHandoffListeners]) {
    try { listener(destination); } catch { /* one subscriber's failure is its own */ }
  }
  return true;
}

/** True while a link is waiting for this conversation's composer. */
export function hasTextHandoffFor(conversationId: string): boolean {
  return textHandoff !== null && textHandoff.conversationId === conversationId;
}

/**
 * The staged link for one conversation, once. Returns `null` when there is no
 * handoff for this conversation or it was already taken, so a composer that
 * mounts twice cannot insert the same link twice.
 */
export function takePendingTextFor(conversationId: string): string | null {
  const pending = textHandoff;
  if (!pending || pending.conversationId !== conversationId) return null;
  textHandoff = null;
  return pending.text;
}

async function readItem(native: NativeShareBridge, token: string, item: SharedItem): Promise<File> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  while (offset < item.size) {
    const length = Math.min(SHARE_ITEM_CHUNK_BYTES, item.size - offset);
    const chunk = await native.readSharedItem({ token, index: item.index, offset, length });
    const part = decodeBase64(chunk?.base64);
    if (part.length !== length) throw new ShareTargetError("INVALID_SHARE", "That shared item could not be read.");
    parts.push(part);
    offset += part.length;
  }
  return new File(parts, item.name, { type: item.mime });
}

function decodeBase64(value: unknown): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string" || value.length === 0) return new Uint8Array(0);
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

// --- payload validation ---------------------------------------------------

function parseShare(value: unknown): SharePreview | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.token !== "string" || !SHARE_TOKEN.test(record.token)) return null;
  const text = typeof record.text === "string" ? record.text : "";
  const items = parseItems(record.items);
  if (!items) return null;
  const refused = parseRefusals(record.refused);
  if (!refused) return null;
  return { token: record.token, text, items, refused };
}

function parseItems(value: unknown): SharedItem[] | null {
  if (!Array.isArray(value) || value.length > SHARE_MAX_ITEMS) return null;
  const items: SharedItem[] = [];
  let total = 0;
  for (let position = 0; position < value.length; position += 1) {
    const entry = value[position];
    if (typeof entry !== "object" || entry === null) return null;
    const record = entry as Record<string, unknown>;
    if (record.index !== position) return null;
    if (typeof record.name !== "string" || record.name.trim() === "" || record.name.length > 400) return null;
    if (typeof record.mime !== "string" || record.mime === "") return null;
    if (typeof record.size !== "number" || !Number.isSafeInteger(record.size)
      || record.size <= 0 || record.size > SHARE_MAX_ITEM_BYTES) return null;
    total += record.size;
    if (total > SHARE_MAX_TOTAL_BYTES) return null;
    items.push({ index: position, name: record.name, mime: record.mime, size: record.size });
  }
  return items;
}

function parseRefusals(value: unknown): ShareRefusal[] | null {
  if (!Array.isArray(value) || value.length > MAX_REFUSALS) return null;
  const refused: ShareRefusal[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return null;
    const record = entry as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.length > 400) return null;
    if (typeof record.reason !== "string" || record.reason === "") return null;
    refused.push({ name: record.name, reason: record.reason });
  }
  return refused;
}
