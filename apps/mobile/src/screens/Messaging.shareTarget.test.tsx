// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { Connections, MessagingThread } from "./Messaging";
import { LiveRegion } from "../components/LiveRegion";
import { MessagingRestoration } from "../components/MessagingRestoration";
import { CHAT_PANE } from "../components/panePreference";

/**
 * The two consequences of this screen's latest integration work:
 *
 * 1. A share staged by the Android sheet and handed to a conversation is
 *    claimed once by that conversation's composer and sent through the
 *    document-capable file lane (not the photo/video staging lane).
 * 2. The conversation list's pane control moves with its state: the open list
 *    hides itself from the list's own bar, and the collapsed rail's head is the
 *    one control that brings it back. The thread header paints neither.
 *
 * The services are the seams. `sendFiles` is not injected as a prop, so the
 * narrowest observable seam is the first call it makes (`uploadChatFile`) and
 * the message it admits (`sendMessagingText`); both are mocked here.
 */

const m = vi.hoisted(() => {
  const view = {
    mode: "CONNECTED", request: "NONE", ownBlocked: false, ownMuted: false,
    ownHidden: false, ownDeclined: false, epoch: "relationship-a", revision: 1,
    pinnedMessageIds: [] as string[],
  };
  // A fresh row object on every call, like a runtime publish rebuilding the
  // conversation index without changing the conversation itself.
  const conversations = () => [{
    conversationId: "chat", peerId: "peer", unreadCount: 0, cachedProjection: view,
  }];
  // Live hand-off subscribers, as `subscribeShareHandoff` maintains them.
  const listeners = new Set<(conversationId: string) => void>();
  const subscribeTo = (listener: (conversationId: string) => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  return {
    view,
    conversations,
    listeners,
    subscribeTo,
    subscribe: vi.fn(subscribeTo),
    chat: {
      accountId: "account", status: "ready", localReady: true, revision: 1,
      error: null as string | null,
      threadSync: { conversationId: "chat", mode: "ready", missing: 0 },
      conversations: conversations(),
      currentProjections: { chat: view } as Record<string, typeof view> | null,
      displayProjections: undefined as Record<string, typeof view> | null | undefined,
    },
    take: vi.fn(),
    upload: vi.fn(),
    text: vi.fn(),
  };
});

vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "account" } }) }));
vi.mock("../services/accountLabels", () => ({
  fetchAccountIdentities: async () => new Map(),
  readCachedAccountIdentities: () => new Map(),
}));
vi.mock("../services/people", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/people")>()),
  searchPeople: vi.fn(),
}));
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => m.chat }));
vi.mock("../services/messaging/runtime", () => ({
  refreshMessaging: vi.fn(),
  getCachedMessagingThreadState: () => null,
  watchMessagingThread: () => () => undefined,
  markMessagingConversationRead: async () => undefined,
  sendMessagingText: (...args: unknown[]) => m.text(...args),
  sendMessagingMedia: vi.fn(),
  sendMessagingVoice: vi.fn(),
  sendMessagingLocation: vi.fn(),
  clearMessagingConversation: vi.fn(),
  removeMessagingMessage: vi.fn(),
  changeMessagingRelationship: vi.fn(),
  readMessagingThreadState: async () => ({ messages: [], media: [], outbox: [] }),
  fetchMessagingReceiptView: async () => ({ context: "authority", readIds: [] }),
  observeMessagingReceipt: async () => true,
  readMessagingMedia: async () => null,
  downloadMessagingMedia: async () => undefined,
  recoverMessagingText: async () => undefined,
  retryMessagingMessage: async () => undefined,
  retryMessagingMedia: async () => undefined,
  setMessagingMuted: async () => undefined,
  pinMessagingMessage: async () => undefined,
  readMessagingUnsentHoldIds: async () => [],
  readMessagingUnsentHold: async () => null,
  purgeMessagingUnsentHold: async () => undefined,
}));
vi.mock("../services/messaging/files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/messaging/files")>()),
  uploadChatFile: (...args: unknown[]) => m.upload(...args),
  removeChatFile: async () => undefined,
  // The file lane's marker, so the assertion names the lane the share used.
  chatFileBody: () => "norfold-file:mock",
}));
vi.mock("../services/messaging/preparePhoto", () => ({ prepareMessagingPhoto: vi.fn() }));
vi.mock("../services/messaging/backupRuntime", () => ({
  driveBackup: () => ({ promptDecision: () => null }),
  startDriveBackup: () => () => undefined,
  clearDriveBackup: () => undefined,
}));
vi.mock("../services/moderation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/moderation")>()),
  submitReport: vi.fn(),
}));
vi.mock("../services/media/nativeMedia", () => ({
  chooseNativeImage: vi.fn(), chooseNativeImages: vi.fn(),
  importNativeImageUri: vi.fn(), importedImageToFile: vi.fn(),
}));
vi.mock("../services/shareTarget", () => ({
  // The Android file handoff this screen claims on mount and on a live event.
  takePendingShareFor: (...args: unknown[]) => m.take(...args),
  subscribeShareHandoff: (listener: (conversationId: string) => void) => m.subscribe(listener),
  // The composer's separate text lane: a report link staged for this
  // conversation. Nothing is staged in these tests, so the take is always
  // empty and the subscription never fires.
  takePendingTextFor: () => null,
  subscribeTextHandoff: () => () => undefined,
}));

const originalWidth = window.innerWidth;

function thread() {
  return <MemoryRouter initialEntries={["/connections/chat"]}>
    <LiveRegion /><MessagingRestoration />
    <Routes><Route path="/connections/:conversationId" element={<MessagingThread />} /></Routes>
  </MemoryRouter>;
}

/** The real split route, so the list and the thread header both render. */
function splitThread() {
  return <MemoryRouter initialEntries={["/chats/chat"]}>
    <LiveRegion /><MessagingRestoration />
    <Routes>
      <Route path="/chats" element={<Connections />}>
        <Route path=":conversationId" element={<MessagingThread />} />
      </Route>
    </Routes>
  </MemoryRouter>;
}

/** What `handOffShare` does to every live subscriber, in order. */
function handOff(conversationId: string) {
  for (const listener of [...m.listeners]) listener(conversationId);
}

/** The composer clears `aria-busy` only after a send releases its admission. */
function composerBusy(): string | null {
  return document.querySelector(".fb-peer-composer")?.getAttribute("aria-busy") ?? null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  m.listeners.clear();
  m.subscribe.mockReset();
  m.subscribe.mockImplementation(m.subscribeTo);
  m.view.mode = "CONNECTED"; m.view.request = "NONE"; m.view.ownBlocked = false;
  m.chat.accountId = "account"; m.chat.status = "ready"; m.chat.localReady = true;
  m.chat.currentProjections = { chat: m.view };
  m.chat.conversations = m.conversations();
  m.take.mockReset().mockResolvedValue([]);
  m.upload.mockReset().mockResolvedValue({
    key: "chat/mock", name: "notes.txt", mime: "text/plain", byteSize: 6, kind: "file",
  });
  m.text.mockReset().mockResolvedValue("saved");
  localStorage.clear();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: vi.fn(() => "blob:test"), revokeObjectURL: vi.fn(),
  }));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, bottom: 200, right: 200, width: 200, height: 200, toJSON: () => ({}),
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1400 });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
});

it("claims the pending share once for this conversation and sends it through the file lane", async () => {
  const shared = new File(["shared"], "notes.txt", { type: "text/plain" });
  m.take.mockResolvedValueOnce([shared]);

  render(thread());

  await waitFor(() => expect(m.take).toHaveBeenCalledTimes(1));
  expect(m.take).toHaveBeenCalledWith("chat");

  // sendFiles crosses `uploadChatFile` first, with the exact File the share
  // produced and the conversation's own scope.
  await waitFor(() => expect(m.upload).toHaveBeenCalledTimes(1));
  expect(m.upload.mock.calls[0]![0]).toBe(shared);
  expect(m.upload.mock.calls[0]![1]).toEqual({ userId: "account", conversationId: "chat" });

  // The uploaded file is then admitted as a file-lane message to this thread's
  // peer. The photo/video staging path would never produce this marker.
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  expect(m.text.mock.calls[0]![2]).toBe("peer");
  expect(m.text.mock.calls[0]![3]).toBe("norfold-file:mock");
  // The settle of the send must not re-run the take.
  expect(m.take).toHaveBeenCalledTimes(1);
});

it("does not take a pending share while the thread cannot accept files", async () => {
  m.view.mode = "REQUEST"; m.view.request = "INCOMING";

  render(thread());
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
  await act(async () => { await Promise.resolve(); });

  expect(m.take).not.toHaveBeenCalled();
});

it("does not consume the handoff again when the conversation row is re-published", async () => {
  const { rerender } = render(thread());
  await waitFor(() => expect(m.take).toHaveBeenCalledTimes(1));

  // A runtime publish hands the screen a new row object for the same
  // conversation; the take effect sees a changed dependency but the mount-scoped
  // latch must keep it from claiming the handoff a second time.
  m.chat.conversations = m.conversations();
  rerender(thread());
  await act(async () => { await Promise.resolve(); });

  expect(m.take).toHaveBeenCalledTimes(1);
});

it("attaches a share handed off while the conversation is already mounted", async () => {
  const shared = new File(["live"], "live.txt", { type: "text/plain" });
  render(thread());
  await waitFor(() => expect(m.take).toHaveBeenCalledTimes(1)); // the cold-start claim
  expect(m.subscribe).toHaveBeenCalledTimes(1);

  m.take.mockResolvedValueOnce([shared]);
  handOff("chat");

  await waitFor(() => expect(m.take).toHaveBeenCalledTimes(2));
  expect(m.take).toHaveBeenLastCalledWith("chat");
  await waitFor(() => expect(m.upload).toHaveBeenCalledTimes(1));
  expect(m.upload.mock.calls[0]![0]).toBe(shared);
});

it("attaches a second handoff into the same mounted conversation", async () => {
  const first = new File(["one"], "one.txt", { type: "text/plain" });
  const second = new File(["two"], "two.txt", { type: "text/plain" });
  const firstSettled = deferred<string>();
  m.text.mockImplementationOnce(() => firstSettled.promise);
  render(thread());
  await waitFor(() => expect(m.take).toHaveBeenCalledTimes(1));

  m.take.mockResolvedValueOnce([first]);
  handOff("chat");
  // The first send is holding the composer's admission; settle it deliberately
  // so the second share is a later gesture, not a second press mid-send.
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  await act(async () => { firstSettled.resolve("saved"); await Promise.resolve(); });
  await waitFor(() => expect(composerBusy()).toBeNull());

  m.take.mockResolvedValueOnce([second]);
  handOff("chat");
  await waitFor(() => expect(m.upload).toHaveBeenCalledTimes(2));
  expect(m.upload.mock.calls[1]![0]).toBe(second);
  expect(m.take).toHaveBeenCalledTimes(3); // mount claim + one per hand-off
});

it("does not consume a handoff while a send still holds the composer", async () => {
  const first = new File(["one"], "one.txt", { type: "text/plain" });
  const second = new File(["two"], "two.txt", { type: "text/plain" });
  const firstSettled = deferred<string>();
  m.text.mockImplementationOnce(() => firstSettled.promise);
  render(thread());
  await waitFor(() => expect(m.take).toHaveBeenCalledTimes(1));

  m.take.mockResolvedValueOnce([first]);
  handOff("chat");
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1)); // first send in flight

  // A share that arrives mid-send is not read: `takePendingShareFor` would clear
  // the handoff and `sendFiles` would refuse it, losing the file silently.
  handOff("chat");
  await act(async () => { await Promise.resolve(); });
  expect(m.take).toHaveBeenCalledTimes(2);

  // The deferred share is claimed once the lane frees, not before.
  m.take.mockResolvedValueOnce([second]);
  await act(async () => { firstSettled.resolve("saved"); await Promise.resolve(); });
  await waitFor(() => expect(m.upload).toHaveBeenCalledTimes(2));
  expect(m.upload.mock.calls[1]![0]).toBe(second);
  expect(m.take).toHaveBeenCalledTimes(3);
});

it("does not consume a handoff addressed to a different conversation", async () => {
  render(thread());
  await waitFor(() => expect(m.take).toHaveBeenCalledTimes(1));

  handOff("someone-else");
  await act(async () => { await Promise.resolve(); });

  expect(m.take).toHaveBeenCalledTimes(1);
  expect(m.take).toHaveBeenCalledWith("chat");
});

it("stops listening when the thread unmounts", async () => {
  const { unmount } = render(thread());
  await waitFor(() => expect(m.subscribe).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(m.take).toHaveBeenCalledTimes(1));

  unmount();
  expect(m.listeners.size).toBe(0);

  handOff("chat");
  await act(async () => { await Promise.resolve(); });
  expect(m.take).toHaveBeenCalledTimes(1);
});

it("renders exactly one list control, in the collapsed rail's head", async () => {
  localStorage.setItem(CHAT_PANE.storageKey, JSON.stringify({ width: 320, collapsed: true }));
  render(splitThread());

  const controls = await screen.findAllByRole("button", { name: /conversation list/i });
  expect(controls).toHaveLength(1);
  // The rail's control, named for what it does while the rail is shown.
  expect(controls[0]!.getAttribute("aria-label")).toBe("Expand conversation list");
  // The thread header no longer carries a pane restore control.
  expect(document.querySelector(".fb-chat-header .fb-chat-icon[aria-label='Hide conversation list']")).toBeNull();
  // The list pane's old AppBar "Collapse conversation list" never comes back.
  expect(screen.queryByRole("button", { name: "Collapse conversation list" })).toBeNull();
});

it("offers one control that hides the open list, and no expand control", async () => {
  render(splitThread());

  // Exactly one control per state: while the list is open it hides itself, and
  // the rail's own expand control does not exist yet.
  const hide = await screen.findByRole("button", { name: "Hide conversation list" });
  expect(screen.getAllByRole("button", { name: "Hide conversation list" })).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Expand conversation list" })).toBeNull();
  // It is the list's own AppBar control, not a second thread-header button.
  expect(hide.closest(".fb-app-bar")).toBeTruthy();
  expect(hide.getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelector(".fb-chat-header [aria-label='Hide conversation list']")).toBeNull();
});
