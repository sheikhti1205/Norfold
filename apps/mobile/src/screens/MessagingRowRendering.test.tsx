// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { MessagingThread, attachmentArrivalWindow } from "./Messaging";
import { LiveRegion } from "../components/LiveRegion";
import { MessagingRestoration } from "../components/MessagingRestoration";
import { VideoPlayerProvider } from "../components/media/VideoPlayerProvider";
import type { MessagingThreadSync } from "../services/messaging/runtime";

/**
 * A publish costs what changed, not what is on screen.
 *
 * jsdom has no frame clock, so this file asserts the property that produces the
 * frame behaviour instead: how many rows paint. The screen runs its real publish
 * path - a new runtime revision, a thread read that hands back a brand-new object
 * for every stored row, exactly as a deserialised snapshot does - and the row's
 * own body renderer counts each paint. An unchanged row must paint zero times;
 * the row whose message moved must paint.
 *
 * The rows are ordinary text messages so every one of them renders exactly one
 * counted body. Nothing here asserts timing: the count is the contract.
 */

const TOTAL = 60;
const CHANGED = 30;

const m = vi.hoisted(() => {
  const view = { mode: "CONNECTED", request: "OUTGOING", ownBlocked: false, ownMuted: false,
    epoch: "relationship-a", revision: 1, pinnedMessageIds: [] as string[] };
  return {
    view,
    reads: 0,
    messages: [] as Record<string, unknown>[],
    chat: {
      accountId: "account", status: "ready", revision: 1, error: null as string | null,
      threadSync: { conversationId: "chat", mode: "ready", missing: 0 } as MessagingThreadSync | null,
      conversations: [{ conversationId: "chat", peerId: "peer", cachedProjection: view }],
      currentProjections: { chat: view } as Record<string, typeof view> | null,
    },
    cached: null as null | { messages: unknown[]; media: unknown[]; outbox: unknown[] },
    watch: vi.fn(), threadRead: vi.fn(), text: vi.fn(), send: vi.fn(), voice: vi.fn(),
    location: vi.fn(), mute: vi.fn(), pin: vi.fn(), prepare: vi.fn(), relationship: vi.fn(),
    read: vi.fn(), download: vi.fn(), remove: vi.fn(), recover: vi.fn(), retry: vi.fn(),
    receipt: vi.fn(), observe: vi.fn(), refresh: vi.fn(), choose: vi.fn(), import: vi.fn(),
    file: vi.fn(), holdIds: vi.fn(), hold: vi.fn(), purgeHold: vi.fn(),
    readNotify: vi.fn(), markRead: vi.fn(),
  };
});

/** One paint per row body render: the row's only path to visible prose. */
const paints = vi.hoisted(() => ({ bodies: [] as string[] }));

vi.mock("../components/ChatMessageText", () => ({
  ChatMessageText: ({ body }: { body: string }) => {
    paints.bodies.push(body);
    return createElement("p", { className: "fb-chat-message-text", dir: "auto" }, body);
  },
}));
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "account" } }) }));
vi.mock("../services/accountLabels", () => ({ fetchAccountIdentities: async () => new Map(), readCachedAccountIdentities: () => new Map() }));
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => m.chat }));
vi.mock("../services/messaging/runtime", () => ({
  getCachedMessagingThreadState: () => m.cached,
  watchMessagingThread: m.watch,
  sendMessagingVoice: m.voice,
  sendMessagingLocation: m.location,
  setMessagingMuted: m.mute,
  pinMessagingMessage: m.pin,
  // A publish is a fresh read: every stored row arrives as a new object even
  // when its content is identical. Only a value comparison can tell which rows
  // actually moved, which is exactly what the transcript now does.
  readMessagingThreadState: () => {
    m.reads += 1;
    return m.threadRead();
  },
  fetchMessagingReceiptView: m.receipt,
  observeMessagingReceipt: m.observe,
  markMessagingConversationRead: (...args: unknown[]) => m.markRead(...args),
  refreshMessaging: m.refresh,
  retryMessagingMedia: m.refresh,
  sendMessagingText: m.text,
  sendMessagingMedia: m.send,
  readMessagingMedia: m.read,
  downloadMessagingMedia: m.download,
  changeMessagingRelationship: m.relationship,
  clearMessagingConversation: async () => {},
  removeMessagingMessage: m.remove,
  recoverMessagingText: m.recover,
  retryMessagingMessage: m.retry,
  readMessagingUnsentHoldIds: m.holdIds,
  readMessagingUnsentHold: m.hold,
  purgeMessagingUnsentHold: m.purgeHold,
}));
vi.mock("../services/messaging/preparePhoto", () => ({ prepareMessagingPhoto: m.prepare }));
vi.mock("../services/moderation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/moderation")>()),
  submitReport: async () => ({ reportId: "receipt" }),
}));
vi.mock("../services/media/nativeMedia", () => ({ chooseNativeImages: m.choose, importNativeImageUri: m.import, importedImageToFile: m.file }));
vi.mock("../services/pushRuntime", () => ({
  captureChatWakeFloorsOnResume: async () => {},
  reportActiveRoute: async () => {},
  reportConversationRead: (...args: unknown[]) => m.readNotify(...args),
}));

function storedText(index: number, body = `Message ${index}`): Record<string, unknown> {
  return {
    id: `m${index}`, conversationId: "chat", authorId: "account", recipientId: "peer",
    body, messageType: "TEXT", createdAt: 1_000 + index * 1_000,
    server: { eventId: `event-${index}`, sequence: index + 1 },
  };
}

function thread() {
  return <VideoPlayerProvider><MemoryRouter initialEntries={["/connections/chat"]}>
    <LiveRegion /><MessagingRestoration />
    <Routes><Route path="/connections/:conversationId" element={<MessagingThread />} /></Routes>
  </MemoryRouter></VideoPlayerProvider>;
}

beforeEach(() => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => "blob:test"), revokeObjectURL: vi.fn() }));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, bottom: 200, right: 200, width: 200, height: 200, toJSON: () => ({}) });
  m.view.mode = "CONNECTED"; m.view.request = "OUTGOING"; m.view.ownBlocked = false; m.view.revision = 1;
  m.chat.accountId = "account"; m.chat.status = "ready"; m.chat.revision = 1; m.chat.error = null;
  m.chat.currentProjections = { chat: m.view };
  m.chat.threadSync = { conversationId: "chat", mode: "ready", missing: 0 };
  m.reads = 0;
  m.messages = Array.from({ length: TOTAL }, (_, index) => storedText(index));
  m.cached = null;
  paints.bodies = [];
  m.watch.mockReset().mockReturnValue(() => undefined);
  m.threadRead.mockReset().mockImplementation(async () => ({
    // Every publish hands back a brand-new object for every stored row, nested
    // `server` included - exactly what a deserialised snapshot is. Only a value
    // comparison can tell the untouched rows apart from the one that moved.
    messages: m.messages.map((message) => message.server
      ? { ...message, server: { ...(message.server as Record<string, unknown>) } }
      : { ...message }),
    outbox: [], media: [],
  }));
  m.text.mockReset().mockResolvedValue("saved");
  m.send.mockReset().mockResolvedValue("media-saved");
  m.read.mockReset().mockResolvedValue(null);
  m.download.mockReset().mockResolvedValue(undefined);
  m.remove.mockReset().mockResolvedValue(undefined);
  m.recover.mockReset().mockResolvedValue(undefined);
  m.retry.mockReset().mockResolvedValue(undefined);
  m.refresh.mockReset().mockResolvedValue(undefined);
  m.relationship.mockReset().mockResolvedValue(undefined);
  m.mute.mockReset().mockResolvedValue(undefined);
  m.pin.mockReset().mockResolvedValue(undefined);
  m.receipt.mockReset().mockResolvedValue({ context: "authority", readIds: [] });
  m.observe.mockReset().mockResolvedValue(true);
  m.holdIds.mockReset().mockImplementation(async () => []);
  m.hold.mockReset().mockImplementation(async () => null);
  m.purgeHold.mockReset().mockImplementation(async () => undefined);
  m.prepare.mockReset();
  m.choose.mockReset(); m.import.mockReset(); m.file.mockReset();
  m.readNotify.mockReset();
  m.markRead.mockReset().mockResolvedValue(undefined);
});

afterEach(() => { cleanup(); attachmentArrivalWindow.ms = 2 * 60_000; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function open(lines = TOTAL) {
  const rendered = render(thread());
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
  expect(document.querySelectorAll(".fb-chat-line").length).toBe(lines);
  return rendered;
}

/** One publish: a new runtime revision, then the read every device does.
 *  A macrotask inside `act` lets the read's continuation and everything it
 *  commits settle before the paint count is read. */
async function publish(rendered: ReturnType<typeof render>) {
  const before = m.reads;
  m.chat.revision += 1;
  rendered.rerender(thread());
  await waitFor(() => expect(m.reads).toBe(before + 1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

it("repaints only the message a publish changed", async () => {
  const rendered = await open();
  const before = paints.bodies.length;
  m.messages = m.messages.map((message) => message.id === `m${CHANGED}`
    ? { ...message, body: `Message ${CHANGED}, edited` } : message);
  await publish(rendered);
  const painted = paints.bodies.slice(before);
  // The changed row repaints; no other row is touched. A thread that repainted
  // every row would list all sixty bodies here.
  expect(painted.length).toBeGreaterThan(0);
  expect(painted.every((body) => body === `Message ${CHANGED}, edited`)).toBe(true);
  // Nothing was remounted to achieve it: the thread still holds every row.
  expect(document.querySelectorAll(".fb-chat-line").length).toBe(TOTAL);
  expect(document.querySelector(`[data-chat-message="m${CHANGED}"]`)?.textContent).toContain("edited");
  expect(document.querySelector('[data-chat-message="m0"]')?.textContent).toContain("Message 0");
});

it("repaints nothing when a publish changed nothing", async () => {
  const rendered = await open();
  const before = paints.bodies.length;
  await publish(rendered);
  expect(paints.bodies.slice(before)).toEqual([]);
});

it("repaints only the row a publish added", async () => {
  const rendered = await open();
  const before = paints.bodies.length;
  m.messages = [...m.messages, storedText(TOTAL, "A new arrival")];
  await publish(rendered);
  expect(new Set(paints.bodies.slice(before))).toEqual(new Set(["A new arrival"]));
  expect(document.querySelectorAll(".fb-chat-line").length).toBe(TOTAL + 1);
});

it("dismisses the conversation's notification from the route read when nothing is unread", async () => {
  // The dock test commits this same state - one peer message, read to the end -
  // so both surfaces hand the shared decision the same evidence.
  m.messages = [{
    id: "m1", conversationId: "chat", authorId: "peer", recipientId: "account",
    body: "Hello from the route", messageType: "TEXT",
    server: { eventId: "event-1", sequence: 1 },
  }];
  const rendered = await open(1);
  await waitFor(() => expect(m.readNotify).toHaveBeenCalled());
  expect(m.markRead).toHaveBeenCalledWith("account", "chat", 1);
  const [account, conversationId, unreadAfterCommit] = m.readNotify.mock.calls[0] ?? [];
  expect(account).toBe("account");
  expect(conversationId).toBe("chat");
  // The device list was taken before this ran; the evidence is the local state
  // after the commit, and nothing in it is left unread.
  await expect((unreadAfterCommit as () => Promise<boolean>)()).resolves.toBe(false);
  rendered.unmount();
});

it("keeps the notification when a peer message arrived after the read commit", async () => {
  let finishRead!: (value: undefined) => void;
  m.markRead.mockImplementation(() => new Promise<undefined>((resolve) => { finishRead = resolve; }));
  const rendered = await open();
  await waitFor(() => expect(m.markRead).toHaveBeenCalled());
  // The push for the next message reached local state while the read was still
  // in flight. The conversation is not caught up, so its notification survives.
  m.messages = [...m.messages, {
    id: "m-unread", conversationId: "chat", authorId: "peer", recipientId: "account",
    body: "A newer message", messageType: "TEXT",
    server: { eventId: "event-unread", sequence: TOTAL + 1 },
  }];
  await act(async () => { finishRead(undefined); });
  await waitFor(() => expect(m.readNotify).toHaveBeenCalled());
  const [, , unreadAfterCommit] = m.readNotify.mock.calls[0] ?? [];
  await expect((unreadAfterCommit as () => Promise<boolean>)()).resolves.toBe(true);
  rendered.unmount();
});

it("starts a reopened chat's missing attachment on this device's own clock", async () => {
  // The sender composed this an hour ago. This device only shows it now, so the
  // row must read as loading - a reopen with a backlog is exactly when a photo
  // whose bytes are already in flight used to be called unavailable.
  const missing = {
    id: "m-media", conversationId: "chat", authorId: "peer", recipientId: "account",
    body: "", messageType: "MEDIA", createdAt: Date.now() - 60 * 60_000,
    server: { eventId: "event-media", sequence: TOTAL + 1 },
  };
  m.messages = [...m.messages, missing];
  await open(TOTAL + 1);
  expect(screen.getByText(/Photo loading/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
});

it("ends that wait on the row's own timer, with no new message object", async () => {
  // A short window stands in for the two-minute one: the same timer, the same
  // transition, observed in milliseconds instead of minutes.
  attachmentArrivalWindow.ms = 500;
  const missing = {
    id: "m-media-timed", conversationId: "chat", authorId: "peer", recipientId: "account",
    body: "", messageType: "MEDIA", createdAt: Date.now() - 60 * 60_000,
    server: { eventId: "event-media", sequence: TOTAL + 1 },
  };
  m.messages = [...m.messages, missing];
  await open(TOTAL + 1);
  const before = paints.bodies.length;
  // No publish, no revision bump and the same message object: only the row's
  // own timer can move it from the loading state to an explicit retry.
  await waitFor(() => expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy(), { timeout: 5_000 });
  expect(screen.getByText(/Photo unavailable/)).toBeTruthy();
  expect(m.messages.at(-1)).toBe(missing);
  expect(paints.bodies.slice(before)).toEqual([]);
  expect(document.querySelectorAll(".fb-chat-line").length).toBe(TOTAL + 1);
});
