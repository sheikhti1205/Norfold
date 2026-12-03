// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { ConversationInfo } from "./ConversationInfo";
import { chatFileBody, type ChatFileMeta } from "../services/messaging/files";

// jsdom's default is 1024px, which `useWideViewport` reads as wide.
const DEFAULT_INNER_WIDTH = window.innerWidth;
function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
}

const m = vi.hoisted(() => {
  const view = {
    conversationId: "chat", peerId: "peer", mode: "CONNECTED", request: "NONE", requestEpoch: null,
    ownHidden: false, ownDeclined: false, ownBlocked: false, ownMuted: false, revision: 1,
  };
  return {
    view,
    chat: {
      accountId: "account", status: "ready", localReady: true, revision: 1,
      conversations: [] as unknown[],
      currentProjections: { chat: view } as Record<string, typeof view> | null,
      displayProjections: undefined as Record<string, typeof view> | null | undefined,
    },
    messages: [] as unknown[], media: [] as unknown[], outbox: [] as unknown[],
    cached: null as null | { messages: unknown[]; media: unknown[]; outbox: unknown[] },
    threadRead: vi.fn(), read: vi.fn(), relationship: vi.fn(), mute: vi.fn(), clear: vi.fn(),
  };
});

vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "account" } }) }));
vi.mock("../services/accountLabels", () => ({
  fetchAccountIdentities: async () => new Map(), readCachedAccountIdentities: () => new Map(),
}));
vi.mock("../services/people", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/people")>()),
  searchPeople: async () => ({ items: [], nextCursor: null }),
}));
// The component subscribes with a selector; honour it so the test exercises the
// same slice the real hook hands back.
vi.mock("../services/messaging/useMessaging", () => ({
  useMessaging: (select?: (snapshot: unknown) => unknown) => select ? select(m.chat) : m.chat,
}));
vi.mock("../services/messaging/runtime", () => ({
  getCachedMessagingThreadState: () => m.cached,
  readMessagingThreadState: () => m.threadRead(),
  readMessagingMedia: (...args: unknown[]) => m.read(...args),
  changeMessagingRelationship: (...args: unknown[]) => m.relationship(...args),
  clearMessagingConversation: (...args: unknown[]) => m.clear(...args),
  setMessagingMuted: (...args: unknown[]) => m.mute(...args),
  runMessagingAuthorityAction: async (_accountId: string | null, work: () => Promise<unknown>) => work(),
  watchMessagingThread: () => () => undefined,
  refreshMessaging: async () => undefined,
  markMessagingConversationRead: async () => undefined,
  sendMessagingText: async () => "message",
  sendMessagingMedia: async () => "message",
  sendMessagingVoice: async () => "message",
  sendMessagingLocation: async () => "message",
  downloadMessagingMedia: async () => undefined,
  retryMessagingMedia: async () => undefined,
  removeMessagingMessage: async () => undefined,
  recoverMessagingText: async () => undefined,
  retryMessagingMessage: async () => undefined,
  fetchMessagingReceiptView: async () => ({ context: "authority", readIds: [] }),
  observeMessagingReceipt: async () => true,
  pinMessagingMessage: async () => undefined,
  readMessagingUnsentHoldIds: async () => [],
  readMessagingUnsentHold: async () => null,
  purgeMessagingUnsentHold: async () => undefined,
}));
vi.mock("../services/messaging/preparePhoto", () => ({ prepareMessagingPhoto: vi.fn() }));
vi.mock("../services/chatFileExport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/chatFileExport")>()),
  saveChatPhoto: vi.fn(),
}));
vi.mock("../services/messaging/files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/messaging/files")>()),
  uploadChatFile: vi.fn(), removeChatFile: vi.fn(),
}));
vi.mock("../services/moderation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/moderation")>()),
  submitReport: async () => ({ reportId: "receipt" }),
}));
vi.mock("../services/media/nativeMedia", () => ({
  chooseNativeImage: vi.fn(), chooseNativeImages: vi.fn(), importNativeImageUri: vi.fn(), importedImageToFile: vi.fn(),
}));
vi.mock("../services/messaging/backupRuntime", () => ({
  driveBackup: () => ({ promptDecision: () => null }),
  startDriveBackup: () => () => undefined,
  clearDriveBackup: () => undefined,
}));

beforeEach(() => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: vi.fn(() => "blob:photo"), revokeObjectURL: vi.fn(),
  }));
  m.view.ownBlocked = false; m.view.ownMuted = false; m.view.ownHidden = false;
  m.chat.accountId = "account"; m.chat.status = "ready"; m.chat.localReady = true; m.chat.revision = 1;
  m.chat.currentProjections = { chat: m.view }; m.chat.displayProjections = undefined;
  m.messages = []; m.media = []; m.outbox = []; m.cached = null;
  m.threadRead.mockReset().mockImplementation(async () => ({
    messages: m.messages, outbox: m.outbox, media: m.media,
  }));
  m.read.mockReset().mockResolvedValue(null);
  m.relationship.mockReset().mockResolvedValue(undefined);
  m.mute.mockReset().mockResolvedValue(undefined);
  m.clear.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); setViewportWidth(DEFAULT_INNER_WIDTH); });

const VIDEO: ChatFileMeta = {
  key: "files/account/chat/clip.mp4", name: "clip.mp4", mime: "video/mp4", byteSize: 2_048, kind: "video",
};
const REPORT: ChatFileMeta = {
  key: "files/account/chat/report.pdf", name: "report.pdf", mime: "application/pdf", byteSize: 512, kind: "pdf",
};

function mount() {
  return render(<MemoryRouter>
    <ConversationInfo accountId="account" conversationId="chat" peer={{ id: "peer", username: "peer", name: "Peer" }} />
  </MemoryRouter>);
}

function mixedMedia() {
  m.messages = [
    { id: "image-message", conversationId: "chat", authorId: "peer", recipientId: "account", body: "",
      messageType: "MEDIA", server: { eventId: "event-1", sequence: 1 } },
    { id: "video-message", conversationId: "chat", authorId: "peer", recipientId: "account",
      body: chatFileBody(VIDEO), messageType: "TEXT", server: { eventId: "event-2", sequence: 2 } },
    { id: "file-message", conversationId: "chat", authorId: "account", recipientId: "peer",
      body: chatFileBody(REPORT), messageType: "TEXT", server: { eventId: "event-3", sequence: 3 } },
  ];
  m.media = [{
    id: "image", messageId: "image-message", direction: "IN", state: "READY",
    mime: "image/jpeg", width: 2, height: 1, byteSize: 8,
  }];
}

it("does not render a Search chat control", async () => {
  mount();
  await screen.findByRole("button", { name: "Unfriend" });
  expect(screen.queryByText("Search chat")).toBeNull();
  expect(screen.queryByRole("link", { name: /search chat/i })).toBeNull();
});

it("offers one Unfriend action and warns before it acts", async () => {
  mount();
  const unfriend = await screen.findByRole("button", { name: "Unfriend" });
  expect(screen.getAllByRole("button", { name: "Unfriend" })).toHaveLength(1);
  expect(screen.queryByText("Remove friend")).toBeNull();

  fireEvent.click(unfriend);
  expect(screen.getByText("Your messages stay here. Either of you can send a new request.")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "Unfriend" })).toHaveLength(1);
  expect(m.relationship).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Unfriend" }));
  await waitFor(() => expect(m.relationship).toHaveBeenCalledWith("account", "chat", "end"));
});

it("keeps Block in the conversation overflow instead of a permanent row", async () => {
  setViewportWidth(390);
  mount();
  await screen.findByRole("button", { name: "Unfriend" });
  // Neither safety action is a permanent row on the page.
  expect(screen.queryByTestId("block-control")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Block / })).toBeNull();
  expect(screen.queryByRole("button", { name: "Report account" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "More conversation actions" }));
  expect(await screen.findByRole("menuitem", { name: "Report account" })).toBeTruthy();
  // React Aria activates a menu item on a real press; focus first, as the
  // keyboard path does, so the click lands on an active item.
  const block = screen.getByRole("menuitem", { name: "Block account" });
  act(() => block.focus());
  fireEvent.click(block);

  const dialog = await screen.findByRole("dialog", { name: "Block account" });
  expect(within(dialog).getByTestId("block-control")).toBeTruthy();
});

it("puts Block and Report on the conversation surface when the viewport has room", async () => {
  setViewportWidth(1269);
  mount();

  // No overflow control at this width: both safety actions are real rows.
  expect(screen.queryByRole("button", { name: "More conversation actions" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Report account" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Block account" })).toBeNull();

  const actions = screen.getByRole("region", { name: "Conversation actions" });
  const block = await screen.findByTestId("block-control");
  // The pill is on the page itself, not inside the compact dialog.
  expect(actions.contains(block)).toBe(true);
  expect(block.closest('[role="dialog"]')).toBeNull();
  expect(block.textContent).toMatch(/^Block /);

  const report = within(actions).getByRole("button", { name: "Report account" });
  fireEvent.click(report);

  // The row opens the one canonical report sheet.
  const dialog = await screen.findByRole("dialog", { name: "Report a problem" });
  expect(within(dialog).getByRole("button", { name: "Send report" })).toBeTruthy();
});

it("shows Images, Videos and Files from the same thread read", async () => {
  mixedMedia();
  m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  mount();

  const images = await screen.findByRole("region", { name: "Images" });
  const videos = screen.getByRole("region", { name: "Videos" });
  const files = screen.getByRole("region", { name: "Files" });
  expect(within(images).getByText("1")).toBeTruthy();
  expect(within(videos).getByText("clip.mp4")).toBeTruthy();
  expect(within(files).getByText("report.pdf")).toBeTruthy();
  expect(m.threadRead).toHaveBeenCalledTimes(1);
});

it("reserves a photo tile with a skeleton and never paints a Loading label", async () => {
  m.messages = [{ id: "image-message", conversationId: "chat", authorId: "peer", recipientId: "account",
    body: "", messageType: "MEDIA", server: { eventId: "event-1", sequence: 1 } }];
  m.media = [{ id: "image", messageId: "image-message", direction: "IN", state: "READY",
    mime: "image/jpeg", width: 2, height: 1, byteSize: 8 }];
  let release!: (bytes: ArrayBuffer | null) => void;
  m.read.mockReturnValue(new Promise((resolve) => { release = resolve; }));
  mount();

  const images = await screen.findByRole("region", { name: "Images" });
  expect(within(images).queryByText(/loading/i)).toBeNull();
  expect(within(images).getAllByTestId("photo-skeleton")).toHaveLength(1);
  // An empty section is hidden, not an empty shell.
  expect(screen.queryByRole("region", { name: "Videos" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Files" })).toBeNull();

  await waitFor(() => expect(m.read).toHaveBeenCalledWith("account", "image"));
  await act(async () => { release(new Uint8Array([1]).buffer as ArrayBuffer); });
  expect(await screen.findByRole("button", { name: "View photo" })).toBeTruthy();
});
