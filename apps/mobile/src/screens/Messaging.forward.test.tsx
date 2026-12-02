// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { MessagingThread } from "./Messaging";
import { LiveRegion } from "../components/LiveRegion";
import { MessagingRestoration } from "../components/MessagingRestoration";
import type { MessagingThreadSync } from "../services/messaging/runtime";
import { chatFileBody } from "../services/messaging/files";

/**
 * Forward selected messages. The suite mounts the real thread with the same
 * boundaries Messaging.bulkDelete mocks and proves the contract that matters:
 * each chosen message becomes a NEW message in the destination through the same
 * send primitives the composer uses, nothing from the source row is copied
 * verbatim, and a row whose bytes are gone is skipped and counted instead of
 * being sent as an empty bubble.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const m = vi.hoisted(() => {
  const view = { mode: "CONNECTED", request: "OUTGOING", ownBlocked: false, ownMuted: false, epoch: "relationship-a", revision: 1, pinnedMessageIds: [] as string[] };
  const destinationView = { ...view };
  const conversations = [
    { conversationId: "chat", peerId: "peer", cachedProjection: view,
      lastMessage: null as { body: string; messageType?: "TEXT" | "MEDIA" | "LOCATION" | "VOICE"; unsentAt?: number; contextReportId?: string } | null,
      lastSequence: 0, unreadCount: 0, pendingCount: 0, updatedAt: 0, projectionObservedAt: 0 },
    { conversationId: "destination", peerId: "peer2", cachedProjection: destinationView,
      lastMessage: null as { body: string } | null,
      lastSequence: 0, unreadCount: 0, pendingCount: 0, updatedAt: 0, projectionObservedAt: 0 },
  ];
  return { view, destinationView, conversations, watch: vi.fn(), chat: { accountId: "account", status: "ready", revision: 1,
    threadSync: { conversationId: "chat", mode: "ready", missing: 0 } as MessagingThreadSync | null,
    conversations: [...conversations],
    currentProjections: { chat: view } },
    messages: [] as unknown[], media: [] as unknown[], outbox: [] as unknown[],
    threadRead: vi.fn(), fetchPost: vi.fn(),
    voice: vi.fn(), location: vi.fn(), mute: vi.fn(), pin: vi.fn(), prepare: vi.fn(), relationship: vi.fn(),
    text: vi.fn(), send: vi.fn(), read: vi.fn(), download: vi.fn(), remove: vi.fn(), recover: vi.fn(),
    retry: vi.fn(), receipt: vi.fn(), observe: vi.fn(), refresh: vi.fn(), choose: vi.fn(), import: vi.fn(),
    file: vi.fn(), fileDownload: vi.fn(), fileUpload: vi.fn(),
    holdIds: vi.fn(async () => [] as string[]), hold: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
    purgeHold: vi.fn(async () => undefined),
    report: vi.fn(async (_input: unknown, _signal?: AbortSignal) => ({ reportId: "receipt" })) };
});
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "account" } }) }));
// The visible name is the identity cache's, so a row is never given an invented
// name. Both the cache read and the fetch resolve to the same two people.
vi.mock("../services/accountLabels", () => {
  function identities(list: readonly string[]) {
    const map = new Map<string, { id: string; username: string; displayName: string; avatarUrl: null }>();
    for (const id of list) {
      if (id === "peer") map.set(id, { id, username: "maya", displayName: "Maya", avatarUrl: null });
      if (id === "peer2") map.set(id, { id, username: "amara", displayName: "Amara", avatarUrl: null });
    }
    return map;
  }
  return {
    readCachedAccountIdentities: (_accountId: string, list: readonly string[]) => identities(list),
    fetchAccountIdentities: async (_accountId: string, list: readonly string[]) => identities(list),
  };
});
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => m.chat }));
vi.mock("../services/messaging/runtime", () => ({ getCachedMessagingThreadState: () => null, watchMessagingThread: m.watch, sendMessagingVoice: m.voice, sendMessagingLocation: m.location, setMessagingMuted: m.mute, pinMessagingMessage: m.pin, readMessagingThreadState: () => m.threadRead(), fetchMessagingReceiptView: m.receipt, observeMessagingReceipt: m.observe, markMessagingConversationRead: async () => {}, refreshMessaging: m.refresh, sendMessagingText: m.text, sendMessagingMedia: m.send, readMessagingMedia: m.read, downloadMessagingMedia: m.download, changeMessagingRelationship: m.relationship, clearMessagingConversation: async () => {}, removeMessagingMessage: m.remove, recoverMessagingText: m.recover, retryMessagingMessage: m.retry, readMessagingUnsentHoldIds: m.holdIds, readMessagingUnsentHold: m.hold, purgeMessagingUnsentHold: m.purgeHold }));
vi.mock("../services/messaging/files", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/messaging/files")>();
  return {
    ...actual,
    downloadChatFile: (key: string) => m.fileDownload(key),
    uploadChatFile: (file: File, options: { userId: string; conversationId: string }) => m.fileUpload(file, options),
  };
});
vi.mock("../services/messaging/backupRuntime", () => ({
  driveBackup: () => ({ promptDecision: () => null }),
  startDriveBackup: () => () => undefined,
  clearDriveBackup: () => undefined,
}));
vi.mock("../services/messaging/preparePhoto", () => ({ prepareMessagingPhoto: m.prepare }));
vi.mock("../services/moderation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/moderation")>()),
  submitReport: (input: unknown, signal?: AbortSignal) => m.report(input, signal),
}));
vi.mock("../services/posts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/posts")>()),
  fetchPost: (id: string) => m.fetchPost(id),
}));
vi.mock("../services/media/nativeMedia", () => ({ chooseNativeImages: m.choose, importNativeImageUri: m.import, importedImageToFile: m.file }));

beforeEach(() => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => "blob:test"), revokeObjectURL: vi.fn() }));
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  m.view.mode = "CONNECTED"; m.view.ownBlocked = false; m.view.pinnedMessageIds = []; m.chat.revision = 1;
  m.messages = []; m.media = []; m.outbox = [];
  m.chat.accountId = "account"; m.chat.status = "ready";
  m.chat.currentProjections = { chat: m.view };
  m.chat.conversations = [...m.conversations];
  m.chat.threadSync = { conversationId: "chat", mode: "ready", missing: 0 };
  m.watch.mockReset().mockReturnValue(() => {});
  m.threadRead.mockReset().mockImplementation(async () => ({ messages: m.messages, outbox: m.outbox, media: m.media }));
  m.fetchPost.mockReset().mockResolvedValue({ id: "report", type: "LOST", title: "Blue wallet", status: "OPEN", attachments: [] });
  m.receipt.mockReset().mockResolvedValue({ context: "authority", readIds: [] });
  m.observe.mockReset().mockResolvedValue(true);
  m.refresh.mockReset().mockResolvedValue(undefined);
  m.text.mockReset().mockResolvedValue("sent");
  m.send.mockReset().mockResolvedValue("sent");
  m.voice.mockReset().mockResolvedValue("sent");
  m.location.mockReset().mockResolvedValue("sent");
  m.read.mockReset().mockResolvedValue(null);
  m.fileDownload.mockReset().mockResolvedValue(new Blob(["report"], { type: "application/pdf" }));
  m.fileUpload.mockReset().mockResolvedValue({ key: "files/account/destination/new-report.pdf", name: "report.pdf", mime: "application/pdf", byteSize: 6, kind: "pdf" });
  m.remove.mockReset().mockResolvedValue(undefined);
  m.holdIds.mockReset().mockImplementation(async () => []);
  m.hold.mockReset().mockImplementation(async () => null);
  m.report.mockReset().mockImplementation(async () => ({ reportId: "receipt" }));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, bottom: 200, right: 200, width: 200, height: 200, toJSON: () => ({}) });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** One stored row with a server position, the shape selection requires. */
function message(id: string, body: string, extras: Record<string, unknown> = {}) {
  return { id, conversationId: "chat", authorId: "peer", recipientId: "account", body,
    messageType: "TEXT", server: { eventId: `event-${id}`, sequence: Number(id.slice(1)) }, ...extras };
}

/** One attachment record, shaped exactly like the stored metadata. */
function attachment(messageId: string, extras: Record<string, unknown> = {}) {
  return { id: `attachment-${messageId}`, messageId, direction: "IN", sha256: "a".repeat(64),
    mime: "image/jpeg", byteSize: 3, width: 1, height: 1, durationMs: null, expiresAt: 123456,
    state: "READY", attempts: 1, lastAccessAt: 0, ...extras };
}

function thread() {
  return <MemoryRouter initialEntries={["/chats/chat"]}><LiveRegion /><MessagingRestoration />
    <Routes><Route path="/chats/:conversationId" element={<MessagingThread />} /></Routes></MemoryRouter>;
}

async function open() {
  render(thread());
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
}

async function enterSelection() {
  fireEvent.click(document.querySelector<HTMLButtonElement>(".fb-chat-message-options")!);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Select" }));
}

async function openForwardSheet() {
  await enterSelection();
  // The menu entry seeds the first row; add every row not already chosen.
  for (const box of within(screen.getByRole("list", { name: "Messages" })).getAllByRole("checkbox")) {
    if (box.getAttribute("aria-checked") !== "true") fireEvent.click(box);
  }
  fireEvent.click(screen.getByRole("button", { name: "Forward selected messages" }));
  return screen.findByRole("dialog", { name: "Forward messages" });
}

describe("forwarding selected messages", () => {
  it("opens from the bar and lists only the other conversation", async () => {
    m.messages = [message("m1", "Hello there")];
    await open();
    const dialog = await openForwardSheet();
    // The open thread's peer is not a destination; another conversation is.
    expect(await within(dialog).findByRole("button", { name: "Forward to Amara" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Forward to Maya" })).toBeNull();
    expect(within(dialog).getByText("Amara")).toBeTruthy();
    expect(m.text).not.toHaveBeenCalled();
  });

  it("says so plainly when there is no other conversation", async () => {
    m.messages = [message("m1", "Hello there")];
    m.chat.conversations = [m.chat.conversations[0]!];
    await open();
    const dialog = await openForwardSheet();
    expect(within(dialog).getByText("No other conversation to forward to.")).toBeTruthy();
  });

  it("forwards text once per press with a fresh id and no copied reply", async () => {
    m.messages = [message("m1", "Hello there", { replyToId: "m0", contextReportId: "00000000-0000-4000-8000-000000000000" })];
    await open();
    await openForwardSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Forward to Amara" }));
    await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
    const call = m.text.mock.calls[0]!;
    expect(call.slice(0, 4)).toEqual(["account", "destination", "peer2", "Hello there"]);
    // The reply target and the report id belong to the source conversation.
    expect(call[4]).toBeUndefined();
    expect(call[5]).toBeUndefined();
    expect(call[6]).toMatch(UUID);
    expect(call[6]).not.toBe("m1");
    // A clean run closes the sheet and ends the mode.
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Forward messages" })).toBeNull());
    expect(screen.queryByRole("group", { name: "Message selection" })).toBeNull();
  });

  it("forwards a photo with attachment metadata rebuilt for the new message", async () => {
    m.messages = [message("m2", "", { messageType: "MEDIA" })];
    m.media = [attachment("m2")];
    m.read.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);
    await open();
    await openForwardSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Forward to Amara" }));
    await waitFor(() => expect(m.send).toHaveBeenCalledTimes(1));
    const call = m.send.mock.calls[0]!;
    expect(call.slice(0, 4)).toEqual(["account", "destination", "peer2", ""]);
    const metadata = call[4] as Record<string, unknown>;
    expect(metadata.direction).toBe("OUT");
    expect(metadata.expiresAt).toBeNull();
    expect(metadata.messageId).toMatch(UUID);
    expect(metadata.messageId).not.toBe("m2");
    expect(metadata.id).not.toBe("attachment-m2");
    // Everything the picture needs travels with it.
    expect(metadata).toMatchObject({ mime: "image/jpeg", byteSize: 3, width: 1, height: 1, durationMs: null });
    expect(call[5]).toBeInstanceOf(ArrayBuffer);
  });

  it("forwards a voice note with the original duration and a new message id", async () => {
    m.messages = [message("m3", "", { messageType: "VOICE" })];
    m.media = [attachment("m3", { mime: "audio/mp4", durationMs: 4200, width: 1, height: 1, byteSize: 3 })];
    m.read.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);
    await open();
    await openForwardSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Forward to Amara" }));
    await waitFor(() => expect(m.voice).toHaveBeenCalledTimes(1));
    const metadata = m.voice.mock.calls[0]![3] as Record<string, unknown>;
    expect(m.voice.mock.calls[0]![4]).toBeInstanceOf(ArrayBuffer);
    expect(metadata).toMatchObject({ direction: "OUT", expiresAt: null, durationMs: 4200, mime: "audio/mp4" });
    expect(metadata.messageId).toMatch(UUID);
  });

  it("forwards a file by re-uploading its bytes under the destination", async () => {
    const original = { key: "files/peer/chat/report-1.pdf", name: "report.pdf", mime: "application/pdf", byteSize: 6, kind: "pdf" as const };
    m.messages = [message("m4", chatFileBody(original, "Here it is"))];
    await open();
    await openForwardSheet();
    fireEvent.click(await screen.findByRole("button", { name: "Forward to Amara" }));
    await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
    // The original key is read, never re-emitted into another conversation.
    expect(m.fileDownload).toHaveBeenCalledWith(original.key);
    expect(m.fileUpload).toHaveBeenCalledTimes(1);
    expect(m.fileUpload.mock.calls[0]![0]).toBeInstanceOf(File);
    expect(m.fileUpload.mock.calls[0]![1]).toEqual({ userId: "account", conversationId: "destination" });
    const rebuilt = chatFileBody(
      { key: "files/account/destination/new-report.pdf", name: "report.pdf", mime: "application/pdf", byteSize: 6, kind: "pdf" },
      "Here it is",
    );
    expect(m.text.mock.calls[0]![3]).toBe(rebuilt);
    expect(m.text.mock.calls[0]![3]).not.toBe(chatFileBody(original, "Here it is"));
  });

  it("skips a photo whose bytes are gone and reports the honest count", async () => {
    m.messages = [message("m5", "", { messageType: "MEDIA" })];
    m.media = [attachment("m5")];
    m.read.mockResolvedValue(null);
    await open();
    const dialog = await openForwardSheet();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Forward to Amara" }));
    const alert = await screen.findByRole("alert");
    expect(m.send).not.toHaveBeenCalled();
    // Nothing was sent, the row keeps its selection, and the sheet stays open.
    expect(screen.getByText("1 selected")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Forward messages" })).toBeTruthy();
    expect(alert.textContent).toBe(
      "0 forwarded · 1 message skipped. It is no longer saved on this device.",
    );
  });

  it("keeps the unforwarded selection when one send is refused", async () => {
    m.messages = [message("m6", "One"), message("m7", "Two")];
    m.text.mockImplementation(async (_account: string, _chat: string, _peer: string, body: string) => {
      if (body === "Two") throw new Error("refused");
      return "sent";
    });
    await open();
    const dialog = await openForwardSheet();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Forward to Amara" }));
    await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
    const alert = await screen.findByRole("alert");
    expect(screen.getByText("1 selected")).toBeTruthy();
    // The sheet is still open, so react-aria marks the screen behind it
    // aria-hidden and no role query can reach the transcript. The rows are still
    // in the document, and that is the fact being asserted: the refused row is
    // still selected while the reader holds the sheet.
    const list = document.querySelector<HTMLElement>('ol[aria-label="Messages"]')!;
    const checked = Array.from(list.querySelectorAll<HTMLElement>('[role="checkbox"]'))
      .filter((box) => box.getAttribute("aria-checked") === "true");
    expect(checked).toHaveLength(1);
    // The suite's identity cache resolves this thread's peer to Maya, so the row
    // names her instead of falling back to "this member".
    expect(checked[0]!.getAttribute("aria-label")).toBe("Select message from Maya: Two");
    expect(alert.textContent).toBe(
      "1 forwarded · 1 message skipped. The chat could not accept it.",
    );
  });

  it("keeps the bar one row with the same controls and no extra header icon", async () => {
    m.messages = [message("m8", "Hello there")];
    await open();
    const headerIcons = () => document.querySelectorAll(".fb-chat-header .fb-chat-icon").length;
    const before = headerIcons();
    await enterSelection();
    // The header no longer carries a Select entry control at all; entering the
    // mode adds only the bar, and must never add the Forward icon to the header.
    expect(headerIcons()).toBeLessThanOrEqual(before);
    // Exactly one Forward control exists, and the bar assertions below are what
    // place it, so no copy of it can be hiding in the header.
    expect(document.querySelectorAll('[aria-label="Forward selected messages"]')).toHaveLength(1);
    const bar = screen.getByRole("group", { name: "Message selection" });
    expect(within(bar).getAllByRole("button").map((control) => control.getAttribute("aria-label")))
      .toEqual(["Cancel selection", "Forward selected messages", "Delete selected messages"]);
    // The message menu's Select entry seeds the row it was opened from.
    expect(within(bar).getByText("1 selected")).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Forward selected messages" })).toHaveProperty("disabled", false);
  });
});
