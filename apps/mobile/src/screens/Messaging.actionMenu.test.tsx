// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { Connections, MessagingThread } from "./Messaging";
import { LiveRegion } from "../components/LiveRegion";
import { MessagingRestoration } from "../components/MessagingRestoration";
import type { MessagingThreadSync } from "../services/messaging/runtime";

/**
 * The per-message action menu. The suite mounts the real thread with the same
 * boundaries Messaging.forward mocks and proves the contract the owner asked
 * for: every row offers the actions it can really perform, in one stable order,
 * with the destructive ones last. Forward and Select are entries on the menu
 * rather than a header control, and Save to device appears when an attachment's
 * bytes can be read or synced, then goes through the export service.
 */
const m = vi.hoisted(() => {
  const view = { mode: "CONNECTED", request: "OUTGOING", ownBlocked: false, ownMuted: false, epoch: "relationship-a", revision: 1, pinnedMessageIds: [] as string[] };
  const conversations = [
    { conversationId: "chat", peerId: "peer", cachedProjection: view,
      lastMessage: null as { body: string } | null,
      lastSequence: 0, unreadCount: 0, pendingCount: 0, updatedAt: 0, projectionObservedAt: 0 },
  ];
  return { view, conversations, watch: vi.fn(), chat: { accountId: "account", status: "ready", revision: 1,
    threadSync: { conversationId: "chat", mode: "ready", missing: 0 } as MessagingThreadSync | null,
    conversations: [...conversations],
    currentProjections: { chat: view } },
    messages: [] as unknown[], media: [] as unknown[], outbox: [] as unknown[],
    threadRead: vi.fn(), fetchPost: vi.fn(),
    voice: vi.fn(), location: vi.fn(), mute: vi.fn(), pin: vi.fn(), prepare: vi.fn(), relationship: vi.fn(),
    text: vi.fn(), send: vi.fn(), read: vi.fn(), download: vi.fn(), remove: vi.fn(), recover: vi.fn(),
    retry: vi.fn(), receipt: vi.fn(), observe: vi.fn(), refresh: vi.fn(), choose: vi.fn(), import: vi.fn(),
    file: vi.fn(), fileDownload: vi.fn(), fileUpload: vi.fn(), savePhoto: vi.fn(),
    holdIds: vi.fn(async () => [] as string[]), hold: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
    purgeHold: vi.fn(async () => undefined),
    report: vi.fn(async (_input: unknown, _signal?: AbortSignal) => ({ reportId: "receipt" })) };
});
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "account" } }) }));
vi.mock("../services/accountLabels", () => {
  function identities(list: readonly string[]) {
    const map = new Map<string, { id: string; username: string; displayName: string; avatarUrl: null }>();
    for (const id of list) {
      if (id === "peer") map.set(id, { id, username: "maya", displayName: "Maya", avatarUrl: null });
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
vi.mock("../services/chatFileExport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/chatFileExport")>()),
  saveChatPhoto: (attachment: unknown, options: unknown) => m.savePhoto(attachment, options),
}));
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
  m.refresh.mockReset().mockResolvedValue(undefined);
  m.read.mockReset().mockResolvedValue(null);
  m.download.mockReset().mockResolvedValue(undefined);
  m.savePhoto.mockReset().mockResolvedValue({ status: "saved" });
  m.pin.mockReset().mockResolvedValue(undefined);
  m.remove.mockReset().mockResolvedValue(undefined);
  m.holdIds.mockReset().mockImplementation(async () => []);
  m.hold.mockReset().mockImplementation(async () => null);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, bottom: 200, right: 200, width: 200, height: 200, toJSON: () => ({}) });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** One stored row with a server position. */
function message(id: string, body: string, extras: Record<string, unknown> = {}) {
  return { id, conversationId: "chat", authorId: "peer", recipientId: "account", body,
    messageType: "TEXT", server: { eventId: `event-${id}`, sequence: Number(id.slice(1)) }, ...extras };
}

/** One attachment record, shaped exactly like the stored metadata. */
function attachment(messageId: string, extras: Record<string, unknown> = {}) {
  return { id: `attachment-${messageId}`, messageId, direction: "IN", sha256: "a".repeat(64),
    mime: "image/jpeg", byteSize: 3, width: 1, height: 1, durationMs: null,
    expiresAt: Date.now() + 60 * 60 * 1000, state: "READY", attempts: 1, lastAccessAt: 0, ...extras };
}

function thread() {
  return <MemoryRouter initialEntries={["/chats/chat"]}><LiveRegion /><MessagingRestoration />
    <Routes><Route path="/chats/:conversationId" element={<MessagingThread />} /></Routes></MemoryRouter>;
}

async function open() {
  render(thread());
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
}

/** Open the row's own actions and return the labels in render order. */
async function openActions(index = 0): Promise<string[]> {
  fireEvent.click(document.querySelectorAll<HTMLButtonElement>(".fb-chat-message-options")[index]!);
  const menu = await screen.findByRole("menu", { name: "Message actions" });
  return within(menu).getAllByRole("menuitem").map((item) => item.textContent ?? "");
}

describe("message actions", () => {
  it("orders a received message's actions and offers no capability it cannot run", async () => {
    m.messages = [message("m1", "Hello there")];
    await open();
    expect(await openActions()).toEqual([
      "Reply", "Copy text", "Forward", "Select", "Pin", "Delete for me", "Report message",
    ]);
    // No Edit and no Call exist anywhere in the product; neither is stubbed in.
    expect(screen.queryByRole("menuitem", { name: /^Edit/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /^Call/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Delete for everyone" })).toBeNull();
    // The destructive control is last, after every ordinary action.
    const labels = within(screen.getByRole("menu", { name: "Message actions" }))
      .getAllByRole("menuitem").map((item) => item.textContent);
    expect(labels.slice(-1)).toEqual(["Report message"]);
  });

  it("orders an own message's actions with Delete for me last", async () => {
    m.messages = [message("m1", "Hello there", { authorId: "account", recipientId: "peer" })];
    await open();
    expect(await openActions()).toEqual([
      "Reply", "Copy text", "Forward", "Select", "Pin", "Unsend", "Delete for me",
    ]);
    expect(screen.queryByRole("menuitem", { name: "Report message" })).toBeNull();
  });

  it("saves a downloadable attachment through the export service, not the server sync", async () => {
    m.messages = [message("m2", "", { messageType: "MEDIA" })];
    m.media = [attachment("m2")];
    m.read.mockResolvedValue(new ArrayBuffer(2));
    m.savePhoto.mockResolvedValue({ status: "saved", location: "downloads" });
    await open();
    expect(await openActions()).toEqual([
      "Reply", "Forward", "Select", "Save to device", "Pin", "Delete for me", "Report message",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Save to device" }));
    await waitFor(() => expect(m.savePhoto).toHaveBeenCalledWith(
      expect.objectContaining({ id: "attachment-m2" }),
      expect.objectContaining({ objectUrl: "blob:test" }),
    ));
    expect(m.download).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId("live-region-announcement").textContent).toBe("Saved to Downloads."));
    expect(vi.mocked(URL.revokeObjectURL)).toHaveBeenCalledWith("blob:test");
  });

  it("offers and saves a sent photo whose retention is unknown", async () => {
    m.messages = [message("m5", "", { messageType: "MEDIA", authorId: "account", recipientId: "peer" })];
    m.media = [attachment("m5", { direction: "OUT", expiresAt: null })];
    m.read.mockResolvedValue(new ArrayBuffer(2));
    await open();
    expect(await openActions()).toEqual([
      "Reply", "Forward", "Select", "Save to device", "Pin", "Unsend", "Delete for me",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Save to device" }));
    await waitFor(() => expect(m.savePhoto).toHaveBeenCalledWith(
      expect.objectContaining({ id: "attachment-m5", direction: "OUT", expiresAt: null }),
      expect.objectContaining({ objectUrl: "blob:test" }),
    ));
    expect(m.download).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId("live-region-announcement").textContent).toBe("Saved."));
  });

  it("syncs an inbound attachment once before saving when no local bytes exist", async () => {
    m.messages = [message("m6", "", { messageType: "MEDIA" })];
    m.media = [attachment("m6", { state: "AWAITING_ACK" })];
    let synced = false;
    m.download.mockImplementation(async () => { synced = true; });
    m.read.mockImplementation(async () => synced ? new ArrayBuffer(2) : null);
    await open();
    expect(await openActions()).toEqual([
      "Reply", "Forward", "Select", "Save to device", "Pin", "Delete for me", "Report message",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Save to device" }));
    await waitFor(() => expect(m.download).toHaveBeenCalledTimes(1));
    expect(m.download).toHaveBeenCalledWith("account", "chat", "attachment-m6");
    await waitFor(() => expect(m.savePhoto).toHaveBeenCalledWith(
      expect.objectContaining({ id: "attachment-m6" }),
      expect.objectContaining({ objectUrl: "blob:test" }),
    ));
    await waitFor(() => expect(screen.getByTestId("live-region-announcement").textContent).toBe("Saved."));
  });

  it("omits Save to device when the attachment's bytes are gone", async () => {
    m.messages = [message("m3", "", { messageType: "MEDIA" })];
    m.media = [attachment("m3", { expiresAt: Date.now() - 1000 })];
    await open();
    const labels = await openActions();
    expect(labels).not.toContain("Save to device");
    expect(screen.queryByRole("menuitem", { name: "Save to device" })).toBeNull();
  });

  it("offers an unsent message only the actions its state still allows", async () => {
    m.messages = [message("m4", "Old words", { unsentAt: 1, authorId: "account", recipientId: "peer" })];
    await open();
    expect(await openActions()).toEqual(["Select", "Delete for me"]);
  });
});

/**
 * The Chats list chrome. The filter is now one full-width four-state row, so it
 * is no longer an `ActionMenu` and no longer a two-item segment with a stray
 * chip. The list app bar's shared magnifier is its only search entry; the inline
 * "Search people or chats" field and its People results are gone.
 */
describe("chats list chrome", () => {
  it("renders one four-state filter row, not a filter menu, and no inline search", async () => {
    Object.defineProperty(window, "innerWidth", { value: 400, configurable: true });
    // A second conversation in an incoming request so the Requests target names
    // its real count rather than a hard-coded zero.
    const incoming = { mode: "REQUEST", request: "INCOMING", ownBlocked: false, ownMuted: false,
      epoch: "relationship-b", revision: 1, pinnedMessageIds: [] as string[] };
    m.chat.conversations = [
      ...m.conversations,
      { conversationId: "req", peerId: "req-peer", cachedProjection: incoming, lastMessage: null,
        lastSequence: 0, unreadCount: 0, pendingCount: 0, updatedAt: 0, projectionObservedAt: 0 },
    ] as never;
    m.chat.currentProjections = { chat: m.view, req: incoming } as never;

    render(<MemoryRouter initialEntries={["/chats"]}><Connections /></MemoryRouter>);

    // The list app bar owns the shared magnifier; the old inline field and its
    // People results are not painted anywhere on the list.
    const chats = await screen.findByRole("region", { name: "Chats" });
    expect(within(chats).getByRole("button", { name: "Search" })).toBeTruthy();
    expect(document.querySelector(".fb-chat-page [data-search-field]")).toBeNull();

    // The old filter menu and the All/Requests segment with its active chip are
    // gone; the list app bar carries no sync control either.
    expect(screen.queryByRole("button", { name: "Filter chats" })).toBeNull();
    expect(document.querySelector(".fb-chat-filters [role='menu'], .fb-chat-filters .fb-seg, .fb-chat-active-filter")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sync messages" })).toBeNull();

    // Four explicit, pressable targets in one row.
    const all = screen.getByRole("button", { name: "All" });
    const unread = screen.getByRole("button", { name: "Unread" });
    const archived = screen.getByRole("button", { name: "Archived" });
    const requestsButton = screen.getByRole("button", { name: "Requests, 1" });
    expect(all.getAttribute("aria-pressed")).toBe("true");
    for (const button of [unread, archived, requestsButton]) {
      expect(button.getAttribute("aria-pressed")).toBe("false");
    }

    // jsdom cannot observe layout, so it cannot see the collapsed word. Encode
    // the real contract instead: every button keeps its word mounted and
    // aria-hidden (the button's own aria-label is the accessible name), and the
    // row holds exactly one decorative pill. The visible-word rule — only the
    // pressed label opens to max-width:150px/opacity:1 — is pinned by
    // Messaging.chatList.css.test.ts, not jsdom.
    const words = [[all, "All"], [unread, "Unread"], [archived, "Archived"],
      [requestsButton, "Requests"]] as const;
    for (const [button, word] of words) {
      expect(within(button).getByText(word).getAttribute("aria-hidden")).toBe("true");
    }
    const pills = document.querySelectorAll(".fb-chat-filters .fb-chat-filter-pill");
    expect(pills).toHaveLength(1);
    expect(pills[0]!.getAttribute("aria-hidden")).toBe("true");

    // Pressing another option moves the pressed state; every word stays mounted.
    fireEvent.click(unread);
    expect(unread.getAttribute("aria-pressed")).toBe("true");
    expect(all.getAttribute("aria-pressed")).toBe("false");
    for (const [button, word] of words) {
      expect(within(button).getByText(word).getAttribute("aria-hidden")).toBe("true");
    }

    // The Requests count badge is its own mounted sibling while pressed.
    fireEvent.click(requestsButton);
    expect(within(requestsButton).getByText("Requests")).toBeTruthy();
    expect(within(requestsButton).getByText("1")).toBeTruthy();
  });
});
