// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { MessagingThread, ThreadSession } from "./Messaging";
import { LiveRegion } from "../components/LiveRegion";
import { MessagingRestoration } from "../components/MessagingRestoration";
import type { MessagingThreadSync } from "../services/messaging/runtime";

/**
 * Bulk selection and delete-for-me. The suite mounts the real thread with the
 * same canonical boundaries MessagingCopyLinks mocks, and proves the one
 * contract that matters: every chosen message travels the existing single
 * delete call, a refusal never cancels its siblings, and the result is never
 * reported as complete when a survivor is still on screen.
 */
const m = vi.hoisted(() => {
  const view = { mode: "CONNECTED", request: "OUTGOING", ownBlocked: false, ownMuted: false, epoch: "relationship-a", revision: 1, pinnedMessageIds: [] as string[] };
  return { view, watch: vi.fn(), chat: { accountId: "account", status: "ready", revision: 1,
    threadSync: { conversationId: "chat", mode: "ready", missing: 0 } as MessagingThreadSync | null,
    conversations: [{ conversationId: "chat", peerId: "peer", cachedProjection: view,
      lastMessage: null as { body: string; messageType?: "TEXT" | "MEDIA" | "LOCATION" | "VOICE"; unsentAt?: number; contextReportId?: string } | null,
      lastSequence: 0, unreadCount: 0, pendingCount: 0, updatedAt: 0, projectionObservedAt: 0 }],
    currentProjections: { chat: view } },
    messages: [] as unknown[], media: [] as unknown[], outbox: [] as unknown[],
    threadRead: vi.fn(), fetchPost: vi.fn(),
    voice: vi.fn(), location: vi.fn(), mute: vi.fn(), pin: vi.fn(), prepare: vi.fn(), relationship: vi.fn(),
    text: vi.fn(), send: vi.fn(), read: vi.fn(), download: vi.fn(), remove: vi.fn(), recover: vi.fn(),
    retry: vi.fn(), receipt: vi.fn(), observe: vi.fn(), refresh: vi.fn(), choose: vi.fn(), import: vi.fn(), file: vi.fn(),
    holdIds: vi.fn(async () => [] as string[]), hold: vi.fn(async (): Promise<Record<string, unknown> | null> => null),
    purgeHold: vi.fn(async () => undefined),
    report: vi.fn(async (_input: unknown, _signal?: AbortSignal) => ({ reportId: "receipt" })) };
});
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "account" } }) }));
vi.mock("../services/accountLabels", () => ({ fetchAccountIdentities: async () => new Map(), readCachedAccountIdentities: () => new Map() }));
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => m.chat }));
vi.mock("../services/messaging/runtime", () => ({ getCachedMessagingThreadState: () => null, watchMessagingThread: m.watch, sendMessagingVoice: m.voice, sendMessagingLocation: m.location, setMessagingMuted: m.mute, pinMessagingMessage: m.pin, readMessagingThreadState: () => m.threadRead(), fetchMessagingReceiptView: m.receipt, observeMessagingReceipt: m.observe, markMessagingConversationRead: async () => {}, refreshMessaging: m.refresh, sendMessagingText: m.text, sendMessagingMedia: m.send, readMessagingMedia: m.read, downloadMessagingMedia: m.download, changeMessagingRelationship: m.relationship, clearMessagingConversation: async () => {}, removeMessagingMessage: m.remove, recoverMessagingText: m.recover, retryMessagingMessage: m.retry, readMessagingUnsentHoldIds: m.holdIds, readMessagingUnsentHold: m.hold, purgeMessagingUnsentHold: m.purgeHold }));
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
  m.chat.conversations[0]!.lastMessage = null;
  m.chat.threadSync = { conversationId: "chat", mode: "ready", missing: 0 };
  m.watch.mockReset().mockReturnValue(() => {});
  m.threadRead.mockReset().mockImplementation(async () => ({ messages: m.messages, outbox: m.outbox, media: m.media }));
  m.fetchPost.mockReset().mockResolvedValue({ id: "report", type: "LOST", title: "Blue wallet", status: "OPEN", attachments: [] });
  m.receipt.mockReset().mockResolvedValue({ context: "authority", readIds: [] });
  m.observe.mockReset().mockResolvedValue(true);
  m.refresh.mockReset().mockResolvedValue(undefined);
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

/** One stored TEXT row with a server position, the shape selection requires. */
function message(id: string, body: string, extras: Record<string, unknown> = {}) {
  return { id, conversationId: "chat", authorId: "peer", recipientId: "account", body,
    messageType: "TEXT", server: { eventId: `event-${id}`, sequence: Number(id.slice(1)) }, ...extras };
}

/** The canonical conversation route: Escape only reaches the thread's own
 *  handlers on the path the app actually serves. */
function thread() {
  return <MemoryRouter initialEntries={["/chats/chat"]}><LiveRegion /><MessagingRestoration />
    <Routes><Route path="/chats/:conversationId" element={<MessagingThread />} /></Routes></MemoryRouter>;
}

async function open() {
  render(thread());
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
}

function rows() {
  return within(screen.getByRole("list", { name: "Messages" })).getAllByRole("checkbox");
}

/** Selection is entered from a message's own actions now: choose Select on the
 *  first row, which seeds that row. */
async function enterSelection() {
  fireEvent.click(document.querySelector<HTMLButtonElement>(".fb-chat-message-options")!);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Select" }));
}

async function selectAll() {
  await enterSelection();
  for (const row of rows()) if (row.getAttribute("aria-checked") !== "true") fireEvent.click(row);
}

describe("bulk message selection", () => {
  it("is absent from an empty conversation", async () => {
    await open();
    expect(document.querySelector(".fb-chat-message-options")).toBeNull();
    expect(screen.queryByRole("group", { name: "Message selection" })).toBeNull();
  });

  it("enters from a message menu and exits with Escape without deleting", async () => {
    m.messages = [message("m1", "Hello there"), message("m2", "Dinner at eight")];
    await open();
    await enterSelection();
    const bar = screen.getByRole("group", { name: "Message selection" });
    expect(within(bar).getByText("1 selected")).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Delete selected messages" })).toHaveProperty("disabled", false);
    // Entering puts the keyboard on the mode's escape hatch, not on a row.
    expect(document.activeElement).toBe(within(bar).getByRole("button", { name: "Cancel selection" }));
    // Row actions are unreachable while choosing: the row's own subtree is inert.
    expect(document.querySelector('[data-chat-message="m1"] .fb-chat-row-surface')!.hasAttribute("inert")).toBe(true);

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("group", { name: "Message selection" })).toBeNull());
    // Focus returns to the screen's Back control, since no header Select
    // control exists any more, and the rows go live again.
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Back to chats" }));
    expect(document.querySelector('[data-chat-message="m1"] .fb-chat-row-surface')!.hasAttribute("inert")).toBe(false);
    expect(m.remove).not.toHaveBeenCalled();
  });

  it("returns focus inside the dock conversation when selection ends there", async () => {
    m.messages = [message("m1", "Hello there"), message("m2", "Dinner at eight")];
    render(<MemoryRouter><LiveRegion />
      <ThreadSession accountId="account" conversationId="chat" surface="dock" /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
    // The dock paints no back link, so the old return target does not exist.
    expect(screen.queryByRole("link", { name: "Back to chats" })).toBeNull();
    await enterSelection();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("group", { name: "Message selection" })).toBeNull());
    // Focus still lands on a node that owns the conversation, never on the
    // document body a removed control would leave it on.
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Conversation" }));
  });

  it("selects mixed rows, counts only deletable ones and deletes exactly those", async () => {
    m.messages = [
      message("m1", "Hello there"),
      // A delivered photo and a delivered voice note are selectable without
      // their media ever being opened.
      message("m2", "", { messageType: "MEDIA" }),
      message("m3", "On my way", { authorId: "account", recipientId: "peer" }),
      // A pending row has no server position and cannot be deleted for me.
      { id: "m4", conversationId: "chat", authorId: "peer", recipientId: "account", body: "Still sending", messageType: "TEXT" },
    ];
    await open();
    await enterSelection();
    const boxes = rows();
    expect(boxes).toHaveLength(3);
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual([
      "Select message from this member: Hello there",
      "Select message from this member: Photo",
      "Select your message: On my way",
    ]);
    // The menu entry seeded m1; the remaining rows are added by tapping.
    for (const box of boxes) if (box.getAttribute("aria-checked") !== "true") fireEvent.click(box);
    expect(screen.getByText("3 selected")).toBeTruthy();
    expect(boxes.every((box) => box.getAttribute("aria-checked") === "true")).toBe(true);

    // Tapping the pending row cannot silently join the count.
    expect(document.querySelector('[data-chat-message="m4"]')!.getAttribute("role")).toBeNull();
    fireEvent.click(document.querySelector('[data-chat-message="m4"]')!);
    expect(screen.getByText("3 selected")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete selected messages" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete 3 messages?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete for me" }));
    await waitFor(() => expect(m.remove.mock.calls).toEqual([
      ["account", "chat", "m1", false],
      ["account", "chat", "m2", false],
      ["account", "chat", "m3", false],
    ]));
    // Success leaves the mode and hands focus back to the Back control.
    await waitFor(() => expect(screen.queryByRole("group", { name: "Message selection" })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Back to chats" }));
  });

  it("toggles with Enter and moves focus between rows with the arrow keys", async () => {
    m.messages = [message("m1", "One"), message("m2", "Two")];
    await open();
    await enterSelection();
    const boxes = rows();
    // The menu entry seeded m1; clear it so the keyboard toggle is observed.
    fireEvent.click(boxes[0]!);
    // Every selectable row is in the tab order; nothing else is.
    expect(boxes.map((box) => box.getAttribute("tabindex"))).toEqual(["0", "0"]);
    boxes[0]!.focus();
    fireEvent.keyDown(boxes[0]!, { key: "Enter" });
    expect(boxes[0]!.getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(boxes[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(boxes[1]);
    fireEvent.keyDown(boxes[1]!, { key: " " });
    expect(boxes[1]!.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("2 selected")).toBeTruthy();
  });

  it("attempts every delete and reports an honest partial result", async () => {
    m.messages = [message("m1", "One"), message("m2", "Two"), message("m3", "Three")];
    m.remove.mockImplementation(async (_account: string, _chat: string, id: string) => {
      if (id === "m2") throw new Error("refused");
    });
    await open();
    await selectAll();
    fireEvent.click(screen.getByRole("button", { name: "Delete selected messages" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete 3 messages?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete for me" }));
    await waitFor(() => expect(m.remove).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    // The survivor stays in the thread, stays selected, and the count tells the
    // truth. Success is never claimed for a row that is still there.
    expect(screen.getByText("1 selected")).toBeTruthy();
    const checked = rows().filter((row) => row.getAttribute("aria-checked") === "true");
    expect(checked).toHaveLength(1);
    expect(checked[0]!.getAttribute("aria-label")).toBe("Select message from this member: Two");
    expect(screen.getByRole("alert").textContent).toBe(
      "2 deleted · 1 message couldn't be deleted. Could not confirm this change. Sync and check your chat before trying again.",
    );
  });

  it("returns focus to the Delete action when the question is cancelled", async () => {
    m.messages = [message("m1", "One")];
    await open();
    await enterSelection();
    fireEvent.click(screen.getByRole("button", { name: "Delete selected messages" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete 1 message?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Delete selected messages" }));
    expect(m.remove).not.toHaveBeenCalled();
    expect(screen.getByText("1 selected")).toBeTruthy();
  });
});
