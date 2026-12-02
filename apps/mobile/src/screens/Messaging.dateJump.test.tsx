// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { localDayKey, MessagingThread } from "./Messaging";
import { LiveRegion } from "../components/LiveRegion";
import { MessagingRestoration } from "../components/MessagingRestoration";
import type { MessagingThreadSync } from "../services/messaging/runtime";
import { formatChatDay } from "../utils/dates";

/**
 * Jumping to a date from the transcript. The suite mounts the real thread with
 * the same boundaries Messaging.forward mocks and proves the contract: the day
 * divider is a real button, it opens a sheet bounded by the days the thread
 * actually spans, and choosing a day lands on the first message of that day (or
 * the first one after it) with the transcript's own focus ring. A single-day
 * thread has nothing to choose, so it jumps without opening a picker.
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
    file: vi.fn(), fileDownload: vi.fn(), fileUpload: vi.fn(),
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
  m.holdIds.mockReset().mockImplementation(async () => []);
  m.hold.mockReset().mockImplementation(async () => null);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, bottom: 200, right: 200, width: 200, height: 200, toJSON: () => ({}) });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Noon keeps the local calendar day stable in every timezone the suite runs in.
const DAY_ONE = new Date(2024, 0, 5, 12, 0, 0).getTime();
const DAY_TWO = new Date(2024, 1, 10, 12, 0, 0).getTime();

/** One stored row with a server position and an explicit local day. */
function message(id: string, body: string, createdAt: number, extras: Record<string, unknown> = {}) {
  return { id, conversationId: "chat", authorId: "peer", recipientId: "account", body, createdAt,
    messageType: "TEXT", server: { eventId: `event-${id}`, sequence: Number(id.slice(1)) }, ...extras };
}

function thread() {
  return <MemoryRouter initialEntries={["/chats/chat"]}><LiveRegion /><MessagingRestoration />
    <Routes><Route path="/chats/:conversationId" element={<MessagingThread />} /></Routes></MemoryRouter>;
}

async function open() {
  render(thread());
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
}

function dividerButtons() {
  return screen.getAllByRole("button", { name: /^Jump to messages from / });
}

async function openDateSheet() {
  fireEvent.click(dividerButtons()[0]!);
  return screen.findByRole("dialog", { name: "Jump to date" });
}

function row(id: string) {
  return document.querySelector<HTMLElement>(`[data-chat-message="${id}"]`);
}

describe("jumping to a message's day", () => {
  it("renders each day divider as a labelled button, not a presentational span", async () => {
    m.messages = [message("m1", "First day", DAY_ONE), message("m2", "Second day", DAY_TWO)];
    await open();
    const dividers = dividerButtons();
    expect(dividers).toHaveLength(2);
    expect(dividers[0]!.tagName).toBe("BUTTON");
    expect(dividers[0]!.getAttribute("aria-label")).toBe(`Jump to messages from ${formatChatDay(DAY_ONE)}`);
    expect(dividers[1]!.getAttribute("aria-label")).toBe(`Jump to messages from ${formatChatDay(DAY_TWO)}`);
    expect(dividers[0]!.closest("li")?.className).toContain("fb-chat-day");
    // The old chip was a presentational list item; nothing role="presentation"
    // is left to hide the day from assistive tech.
    expect(document.querySelector('.fb-chat-day[role="presentation"]')).toBeNull();
  });

  it("opens a date sheet bounded by the days the thread actually spans", async () => {
    m.messages = [message("m1", "First day", DAY_ONE), message("m2", "Second day", DAY_TWO)];
    await open();
    const dialog = await openDateSheet();
    expect(within(dialog).getByRole("button", { name: "Oldest" })).toHaveProperty("disabled", false);
    expect(within(dialog).getByRole("button", { name: "Latest" })).toHaveProperty("disabled", false);
    // A chat bound is the thread's own span; the clock's "Today" is not offered.
    expect(within(dialog).queryByRole("button", { name: "Today" })).toBeNull();
  });

  it("opens the picker on the day whose divider was pressed", async () => {
    m.messages = [message("m1", "First day", DAY_ONE), message("m2", "Second day", DAY_TWO)];
    await open();
    const [oldest, newest] = dividerButtons();
    fireEvent.click(oldest!);
    const dialog = await screen.findByRole("dialog", { name: "Jump to date" });
    // The divider names its own month, not the thread's newest one.
    expect(within(dialog).getByRole("heading", { name: /January 2024/i })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Jump to date" })).toBeNull());
    fireEvent.click(newest!);
    const reopened = await screen.findByRole("dialog", { name: "Jump to date" });
    expect(within(reopened).getByRole("heading", { name: /February 2024/i })).toBeTruthy();
  });

  it("keeps the newest day for an opener that names none", async () => {
    m.messages = [message("m1", "First day", DAY_ONE), message("m2", "Second day", DAY_TWO)];
    await open();
    fireEvent.click(dividerButtons()[0]!);
    const dividerSheet = await screen.findByRole("dialog", { name: "Jump to date" });
    expect(within(dividerSheet).getByRole("heading", { name: /January 2024/i })).toBeTruthy();
    fireEvent.click(within(dividerSheet).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Jump to date" })).toBeNull());

    // The search sheet's Jump to date names no day, so the divider's January
    // must not leak into it: an opener with no day keeps the newest one.
    fireEvent.click(screen.getByRole("button", { name: "Conversation options" }));
    fireEvent.click(await screen.findByRole("button", { name: "Search chat" }));
    const search = await screen.findByRole("dialog", { name: "Search chat" });
    fireEvent.click(within(search).getByRole("button", { name: "Jump to date" }));
    const picker = await screen.findByRole("dialog", { name: "Jump to date" });
    expect(within(picker).getByRole("heading", { name: /February 2024/i })).toBeTruthy();
  });

  it("jumps to the first message of the oldest day", async () => {
    m.messages = [message("m1", "First day", DAY_ONE), message("m2", "Second day", DAY_TWO)];
    await open();
    const dialog = await openDateSheet();
    fireEvent.click(within(dialog).getByRole("button", { name: "Oldest" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(row("m1")?.querySelector(".fb-chat-message")?.className).toMatch(/fb-chat-flash-[ab]/));
    expect(document.activeElement).toBe(row("m1"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Jump to date" })).toBeNull());
  });

  it("jumps to the newest message for the latest day", async () => {
    m.messages = [message("m1", "First day", DAY_ONE), message("m2", "Second day", DAY_TWO)];
    await open();
    const dialog = await openDateSheet();
    fireEvent.click(within(dialog).getByRole("button", { name: "Latest" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(row("m2")?.querySelector(".fb-chat-message")?.className).toMatch(/fb-chat-flash-[ab]/));
    expect(document.activeElement).toBe(row("m2"));
  });

  it("jumps without a picker when the whole thread is one day", async () => {
    m.messages = [message("m1", "Morning", DAY_ONE), message("m2", "Evening", DAY_ONE + 8 * 60 * 60 * 1000)];
    await open();
    expect(dividerButtons()).toHaveLength(1);
    fireEvent.click(dividerButtons()[0]!);
    // Nothing to choose: the first message of that day is the destination, and
    // no sheet is raised for a single-day thread.
    expect(screen.queryByRole("dialog", { name: "Jump to date" })).toBeNull();
    await waitFor(() => expect(row("m1")?.querySelector(".fb-chat-message")?.className).toMatch(/fb-chat-flash-[ab]/));
  });

  it("offers Jump to date above the search results and opens the same picker", async () => {
    m.messages = [message("m1", "Hello there", DAY_ONE), message("m2", "Second day", DAY_TWO)];
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Conversation options" }));
    fireEvent.click(await screen.findByRole("button", { name: "Search chat" }));
    const sheet = await screen.findByRole("dialog", { name: "Search chat" });
    const jump = within(sheet).getByRole("button", { name: "Jump to date" });
    const results = sheet.querySelector(".fb-chat-search-results")!;
    expect(jump.compareDocumentPosition(results) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(jump);
    await screen.findByRole("dialog", { name: "Jump to date" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search chat" })).toBeNull());
  });

  it("builds day keys from the local calendar, never a UTC slice", () => {
    expect(localDayKey(new Date(2024, 0, 5, 23, 30).getTime())).toBe("2024-01-05");
    expect(localDayKey(new Date(2024, 11, 31, 0, 5).getTime())).toBe("2024-12-31");
  });
});
