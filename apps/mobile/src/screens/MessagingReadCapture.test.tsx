// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { MessagingThread } from "./Messaging";
import { LiveRegion } from "../components/LiveRegion";
import { MessagingRestoration } from "../components/MessagingRestoration";
import { VideoPlayerProvider } from "../components/media/VideoPlayerProvider";
import type { MessagingThreadSync } from "../services/messaging/runtime";

/**
 * Where the read that opens a thread is measured from.
 *
 * The account layer marks a thread read before it reports that read, so a
 * position captured inside the report is already the read's own and a strict
 * advance past it can never hold - the notification the reader just opened is
 * left on the device. The position has to be taken on entry, from the state the
 * thread still stands at, and the read has to wait for it. This file asserts
 * that ordering and its one-arm-per-conversation guard; the rule that turns a
 * position into a dismissal lives in pushRuntime and is tested there.
 */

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
    markRead: vi.fn(), capture: vi.fn(), readNotify: vi.fn(),
  };
});

vi.mock("../components/ChatMessageText", () => ({
  ChatMessageText: ({ body }: { body: string }) => createElement("p", { className: "fb-chat-message-text", dir: "auto" }, body),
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
  captureChatWakeFloorsOnResume: (...args: unknown[]) => m.capture(...args),
  reportActiveRoute: async () => {},
  reportConversationRead: (...args: unknown[]) => m.readNotify(...args),
}));

function peerMessage(sequence: number, body = `Message ${sequence}`): Record<string, unknown> {
  return {
    id: `m${sequence}`, conversationId: "chat", authorId: "peer", recipientId: "account",
    body, messageType: "TEXT", createdAt: 1_000 + sequence * 1_000,
    server: { eventId: `event-${sequence}`, sequence },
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
  m.messages = [peerMessage(1)];
  m.cached = null;
  m.watch.mockReset().mockReturnValue(() => undefined);
  m.threadRead.mockReset().mockImplementation(async () => ({
    messages: m.messages.map((message) => ({ ...message, server: { ...(message.server as Record<string, unknown>) } })),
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
  m.markRead.mockReset().mockResolvedValue(undefined);
  m.capture.mockReset().mockResolvedValue(undefined);
  m.readNotify.mockReset();
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("measures the conversation's wakes on entry, before the read it opens the thread with", async () => {
  // A wake the device already listed for this chat. Its position can only be
  // taken from the state the thread stands at before this read; once the read
  // is committed, the state it left behind is the read's own and proves no
  // advance. Hold the capture open so the ordering is observable rather than
  // merely fast.
  let releaseCapture!: () => void;
  m.capture.mockImplementation(() => new Promise<void>((resolve) => { releaseCapture = resolve; }));

  render(thread());
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
  await waitFor(() => expect(m.capture).toHaveBeenCalledWith("account", "chat"));
  // Nothing is marked read while the wake's position is still being measured:
  // the read waits on that promise, so it cannot anchor the wake behind it.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(m.markRead).not.toHaveBeenCalled();

  await act(async () => { releaseCapture(); });
  await waitFor(() => expect(m.markRead).toHaveBeenCalledWith("account", "chat", 1));
});

it("arms the entry capture once, not again when a new message arrives", async () => {
  // The effect re-runs whenever `highest` moves, and re-arming would spend a
  // fresh native listing for positions that are already held
  // first-observation-wins. One arm per conversation is the contract.
  const rendered = render(thread());
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
  await waitFor(() => expect(m.markRead).toHaveBeenCalledWith("account", "chat", 1));

  const reads = m.reads;
  m.messages = [peerMessage(1), peerMessage(2, "A new arrival")];
  m.chat.revision += 1;
  rendered.rerender(thread());
  await waitFor(() => expect(m.reads).toBeGreaterThan(reads));
  await waitFor(() => expect(m.markRead).toHaveBeenCalledWith("account", "chat", 2));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

  expect(m.capture).toHaveBeenCalledTimes(1);
  expect(m.capture).toHaveBeenCalledWith("account", "chat");
  rendered.unmount();
});
