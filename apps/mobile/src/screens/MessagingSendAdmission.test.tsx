// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { MessagingThread, ThreadSession } from "./Messaging";
import { LiveRegion } from "../components/LiveRegion";
import { MessagingRestoration } from "../components/MessagingRestoration";
import type { MessagingThreadSync } from "../services/messaging/runtime";
import { EXPRESSION_RECENTS_KEY } from "../services/expressionRecents";

const m = vi.hoisted(() => {
  const view = { mode: "CONNECTED", request: "OUTGOING", ownBlocked: false, ownMuted: false, epoch: "relationship-a", revision: 1, pinnedMessageIds: [] as string[] };
  return {
    view,
    chat: {
      accountId: "account", status: "ready", revision: 1, error: null as string | null,
      threadSync: { conversationId: "chat", mode: "ready", missing: 0 } as MessagingThreadSync | null,
      conversations: [{ conversationId: "chat", peerId: "peer", cachedProjection: view }],
      currentProjections: { chat: view } as Record<string, typeof view> | null,
    },
    messages: [] as Record<string, unknown>[], media: [] as Record<string, unknown>[],
    outbox: [] as Record<string, unknown>[],
    cached: null as null | { messages: unknown[]; media: unknown[]; outbox: unknown[] },
    watch: vi.fn(), threadRead: vi.fn(), text: vi.fn(), send: vi.fn(), voice: vi.fn(),
    location: vi.fn(), mute: vi.fn(), pin: vi.fn(), prepare: vi.fn(), relationship: vi.fn(),
    read: vi.fn(), download: vi.fn(), remove: vi.fn(), recover: vi.fn(), retry: vi.fn(),
    receipt: vi.fn(), observe: vi.fn(), refresh: vi.fn(), choose: vi.fn(), import: vi.fn(),
    file: vi.fn(), holdIds: vi.fn(), hold: vi.fn(), purgeHold: vi.fn(),
    upload: vi.fn(), removeFile: vi.fn(), fileBody: vi.fn(),
    report: vi.fn(async (_input: unknown, _signal?: AbortSignal) => ({ reportId: "receipt" })),
  };
});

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
  readMessagingThreadState: () => m.threadRead(),
  fetchMessagingReceiptView: m.receipt,
  observeMessagingReceipt: m.observe,
  markMessagingConversationRead: async () => {},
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
vi.mock("../services/messaging/files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/messaging/files")>()),
  uploadChatFile: (...args: unknown[]) => m.upload(...args),
  removeChatFile: (...args: unknown[]) => m.removeFile(...args),
  chatFileBody: (...args: unknown[]) => m.fileBody(...args),
}));
vi.mock("../services/moderation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/moderation")>()),
  submitReport: (input: unknown, signal?: AbortSignal) => m.report(input, signal),
}));
vi.mock("../services/media/nativeMedia", () => ({ chooseNativeImages: m.choose, importNativeImageUri: m.import, importedImageToFile: m.file }));

const STICKER = "MediaViews";

beforeEach(() => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => "blob:test"), revokeObjectURL: vi.fn() }));
  m.view.mode = "CONNECTED"; m.view.ownBlocked = false; m.view.revision = 1;
  m.view.request = "OUTGOING";
  m.chat.accountId = "account"; m.chat.status = "ready"; m.chat.revision = 1; m.chat.error = null;
  m.chat.currentProjections = { chat: m.view };
  m.chat.threadSync = { conversationId: "chat", mode: "ready", missing: 0 };
  m.messages = []; m.media = []; m.outbox = []; m.cached = null;
  m.watch.mockReset().mockReturnValue(() => undefined);
  m.threadRead.mockReset().mockImplementation(async () => ({ messages: m.messages, outbox: m.outbox, media: m.media }));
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
  m.report.mockReset().mockImplementation(async () => ({ reportId: "receipt" }));
  m.choose.mockReset(); m.import.mockReset(); m.file.mockReset(); m.prepare.mockReset();
  m.upload.mockReset().mockResolvedValue({ key: "chat/mock", name: "notes.txt", mime: "text/plain", size: 5 });
  m.removeFile.mockReset().mockResolvedValue(undefined);
  m.fileBody.mockReset().mockReturnValue("norfold-file:mock");
  localStorage.clear();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, bottom: 200, right: 200, width: 200, height: 200, toJSON: () => ({}),
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

function thread() {
  return <MemoryRouter initialEntries={["/connections/chat"]}><LiveRegion /><MessagingRestoration />
    <Routes><Route path="/connections/:conversationId" element={<MessagingThread />} /></Routes></MemoryRouter>;
}
async function open() {
  const rendered = render(thread());
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
  return rendered;
}
function field() { return screen.getByRole("textbox", { name: "Message" }); }
function sendButton() { return screen.getByRole("button", { name: "Send message" }); }

/** A deferred admission that reports the durable boundary on demand, so the
 *  view refresh stays blocked exactly where a slow local read would. */
function deferAdmission() {
  let admitted!: () => void;
  let finish!: (value: string | { id: string; viewStale: true }) => void;
  m.text.mockImplementation((...args: unknown[]) => {
    admitted = args[7] as () => void;
    return new Promise((resolve) => { finish = resolve; });
  });
  return { admitted: () => admitted, finish: (value: string | { id: string; viewStale: true }) => finish(value) };
}

/** Every admission the composer starts, in call order, each with its own
 *  durable callback, its own settle and its own refusal. */
function admissions() {
  const calls: Array<{ admitted: () => void; finish: (value: string) => void; reject: (error: Error) => void }> = [];
  m.text.mockImplementation((...args: unknown[]) => new Promise<string>((resolve, reject) => {
    const admitted = args[7] as (() => void) | undefined;
    calls.push({ admitted: () => admitted?.(), finish: resolve, reject });
  }));
  return calls;
}

const REPORT_ID = "8f14e45f-ceea-467f-a1d2-3b5c4d6e7f80";

/** The thread body without the route wrapper, so a rerender can serve the same
 *  instance with another owner exactly as an in-place account change would. */
function ownedThread(accountId: string) {
  return <MemoryRouter initialEntries={[`/connections/chat?report=${REPORT_ID}`]}>
    <LiveRegion /><MessagingRestoration />
    <ThreadSession accountId={accountId} conversationId="chat" />
  </MemoryRouter>;
}

it("clears the submitted draft at admission, before the durable boundary", async () => {
  const admission = deferAdmission();
  await open();
  fireEvent.change(field(), { target: { value: "Saved before the read" } });
  fireEvent.click(sendButton());
  expect(m.text).toHaveBeenCalledTimes(1);
  // The words leave the field when the press is admitted, not when the view
  // refresh resolves: the next activation already finds an empty field.
  expect(field()).toHaveProperty("value", "");
  expect(document.querySelector(".fb-chat-status-sending")).toBeTruthy();
  expect(screen.queryByText("Sending…")).toBeNull();

  act(() => admission.admitted()());
  // The durable boundary does not clear the field a second time.
  expect(field()).toHaveProperty("value", "");
  expect(within(screen.getByRole("list", { name: "Messages" })).getAllByText("Saved before the read")).toHaveLength(1);
  expect(screen.queryByText("Not sent")).toBeNull();
  expect(screen.queryByText("Your message was not sent. Tap Retry on it.")).toBeNull();
  // Still unsettled at the durable boundary: the clock mark, never prose.
  expect(document.querySelector(".fb-chat-status-sending")).toBeTruthy();
  expect(screen.queryByText("Sending…")).toBeNull();
});

it("keeps the rejected message on screen with its stable identity instead of clearing it as sent", async () => {
  m.text.mockRejectedValueOnce(new Error("admission failed")).mockResolvedValueOnce("saved");
  await open();
  fireEvent.change(field(), { target: { value: "Rejected" } });
  fireEvent.click(sendButton());
  await screen.findByText("Your message was not sent. Tap Retry on it.");
  expect(document.querySelector(".fb-chat-status-failed .sr-only")?.textContent).toBe("Not sent");
  expect(within(screen.getByRole("list", { name: "Messages" })).getAllByText("Rejected")).toHaveLength(1);

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  // The retry is the same admitted identity, never a second message.
  expect(m.text.mock.calls[1]?.[6]).toBe(m.text.mock.calls[0]?.[6]);
});

it("never erases typing that arrived before the admission settled", async () => {
  const admission = deferAdmission();
  await open();
  fireEvent.change(field(), { target: { value: "First" } });
  fireEvent.click(sendButton());
  fireEvent.change(field(), { target: { value: "Second" } });
  act(() => admission.admitted()());
  expect(field()).toHaveProperty("value", "Second");
  // The bubble carries the submitted revision, not the newer typing.
  expect(within(screen.getByRole("list", { name: "Messages" })).getAllByText("First")).toHaveLength(1);
  expect(within(screen.getByRole("list", { name: "Messages" })).queryByText("Second")).toBeNull();
});

it("submits the draft captured at activation across the incoming-request accept round trip", async () => {
  m.view.mode = "REQUEST"; m.view.request = "INCOMING";
  let accept!: () => void;
  m.relationship.mockImplementation(() => new Promise<undefined>((resolve) => { accept = () => resolve(undefined); }));
  const admission = deferAdmission();
  await open();
  fireEvent.change(field(), { target: { value: "First" } });
  fireEvent.click(sendButton());
  await waitFor(() => expect(m.relationship).toHaveBeenCalledTimes(1));
  // The composer is read-only while the accept runs, but the submission must
  // bind to the words it was activated with: a draft write that lands during
  // the round trip may never retarget the message or be cleared as if sent.
  expect(field()).toHaveProperty("readOnly", true);
  fireEvent.change(field(), { target: { value: "Second" } });
  await act(async () => { accept(); });
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  expect(m.text.mock.calls[0]?.[3]).toBe("First");
  expect(field()).toHaveProperty("value", "Second");
  // The committed callback clears only the submitted revision; the newer words
  // stay exactly as typed.
  act(() => admission.admitted()());
  expect(field()).toHaveProperty("value", "Second");
  await act(async () => admission.finish("saved"));
  await waitFor(() => expect(field()).toHaveProperty("value", "Second"));
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("Not sent")).toBeNull();
});

it("ignores a press made while an admission is uncommitted and keeps its words", async () => {
  const admission = deferAdmission();
  await open();
  fireEvent.change(field(), { target: { value: "Once" } });
  fireEvent.click(sendButton());
  expect(m.text).toHaveBeenCalledTimes(1);
  // A second activation while the first is uncommitted is not queued into a
  // second message; its words stay in the field for a later deliberate press.
  fireEvent.change(field(), { target: { value: "Next" } });
  fireEvent.click(sendButton());
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(field()).toHaveProperty("value", "Next");

  act(() => admission.admitted()());
  // The durable boundary does not mint the ignored activation.
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(field()).toHaveProperty("value", "Next");

  fireEvent.click(sendButton());
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  expect(m.text.mock.calls[1]?.[3]).toBe("Next");
});

it("keeps newer typing out of the first message and sends it on a later press", async () => {
  const calls = admissions();
  await open();
  fireEvent.change(field(), { target: { value: "First" } });
  fireEvent.click(sendButton());
  expect(m.text).toHaveBeenCalledTimes(1);
  fireEvent.change(field(), { target: { value: "Second" } });
  // The field is never disabled, so the person keeps typing; the press that
  // follows lands while the first admission is uncommitted and is ignored.
  expect(field()).toHaveProperty("disabled", false);
  fireEvent.click(sendButton());
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(field()).toHaveProperty("value", "Second");
  const transcript = within(screen.getByRole("list", { name: "Messages" }));
  expect(transcript.getAllByText("First")).toHaveLength(1);
  expect(transcript.queryByText("Second")).toBeNull();

  act(() => calls[0]?.admitted());
  // The first admission bound the words it was pressed with, and the newer
  // typing survives its durable boundary.
  expect(m.text.mock.calls[0]?.[3]).toBe("First");
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(field()).toHaveProperty("value", "Second");

  fireEvent.click(sendButton());
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  expect(m.text.mock.calls[1]?.[3]).toBe("Second");

  act(() => calls[1]?.admitted());
  expect(field()).toHaveProperty("value", "");
  expect(transcript.getAllByText("Second")).toHaveLength(1);
  expect(screen.queryByText("Not sent")).toBeNull();
  await act(async () => { calls[0]?.finish("saved"); calls[1]?.finish("saved"); });
});

it("sends one message for repeated presses with no typing between", async () => {
  const calls = admissions();
  await open();
  fireEvent.change(field(), { target: { value: "Three times" } });
  const button = sendButton();
  act(() => { button.click(); button.click(); button.click(); });
  // The first press admits and empties the field. The two that follow find it
  // empty and hit the `!draft.trim()` guard: a repeated submit (form submit
  // plus button press, or an impatient double tap) must not fan out.
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(calls).toHaveLength(1);

  act(() => calls[0]?.admitted());
  expect(m.text).toHaveBeenCalledTimes(1);

  // Once that press is durable, a deliberate new message still sends.
  fireEvent.change(field(), { target: { value: "Once more" } });
  act(() => button.click());
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));

  expect(m.text.mock.calls.map((call) => call[3])).toEqual(["Three times", "Once more"]);
  await act(async () => { calls[0]?.finish("saved"); calls[1]?.finish("saved"); });
  expect(within(screen.getByRole("list", { name: "Messages" })).getAllByText("Three times")).toHaveLength(1);
  expect(screen.queryByText("Not sent")).toBeNull();
});

it("turns the 2026-12-01 activation flood into one message with the final words", async () => {
  // The reported thread: one typed string, 59 activations, growing prefixes.
  // The words were typed to their final state, then send was activated 59 times
  // while the first admission was still uncommitted. Only one message may leave,
  // and it must carry the final draft — not the first prefix, not 59 rows.
  const admission = deferAdmission();
  await open();
  const final = "sdfvfvfdvdfvdfvdfvdfv";
  fireEvent.change(field(), { target: { value: final } });
  const button = sendButton();
  act(() => { for (let i = 0; i < 59; i += 1) button.click(); });
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(m.text.mock.calls[0]?.[3]).toBe(final);
  expect(field()).toHaveProperty("value", "");

  await act(async () => { admission.admitted()(); admission.finish("saved"); });
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(within(screen.getByRole("list", { name: "Messages" })).getAllByText(final)).toHaveLength(1);
  expect(screen.queryByText("Not sent")).toBeNull();
});

it("does not queue the activations that arrive while the first send is uncommitted", async () => {
  // The same flood with the draft still growing: each state is activated, and
  // every activation after the first must be ignored rather than queued. The
  // single message is the press that opened the admission; the latest words
  // stay in the field for a deliberate later press.
  const admission = deferAdmission();
  await open();
  const final = "sdfvfvfdvdfvdfvdfvdfv";
  const button = sendButton();
  for (let i = 1; i <= final.length; i += 1) {
    fireEvent.change(field(), { target: { value: final.slice(0, i) } });
    fireEvent.click(button);
  }
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(m.text.mock.calls[0]?.[3]).toBe(final.slice(0, 1));
  expect(field()).toHaveProperty("value", final);

  await act(async () => { admission.admitted()(); admission.finish("saved"); });
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(within(screen.getByRole("list", { name: "Messages" })).getAllByText(final.slice(0, 1))).toHaveLength(1);
  expect(screen.queryByText("Not sent")).toBeNull();
});

it("continues after a rejected admission and reports the failure once", async () => {
  const calls = admissions();
  await open();
  const button = sendButton();
  // The first press admits; the presses that follow while it is uncommitted are
  // ignored, and the field keeps the last thing typed.
  fireEvent.change(field(), { target: { value: "First" } });
  act(() => button.click());
  fireEvent.change(field(), { target: { value: "Second" } });
  act(() => button.click());
  fireEvent.change(field(), { target: { value: "Third" } });
  act(() => button.click());
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(field()).toHaveProperty("value", "Third");

  await act(async () => calls[0]?.reject(new Error("refused")));
  // The rejected message keeps its bubble and reports the failure once; the
  // reader's newer "Third" is never clobbered by a restore.
  expect(field()).toHaveProperty("value", "Third");
  expect(screen.getAllByText("Your message was not sent. Tap Retry on it.")).toHaveLength(1);
  expect(m.text).toHaveBeenCalledTimes(1);

  // The rejection released the latch, so the retained words are a new message.
  await act(async () => { button.click(); });
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  expect(m.text.mock.calls[1]?.[3]).toBe("Third");
  await act(async () => calls[1]?.finish("saved"));
});

it("keeps a press made during the incoming-request accept round trip for a later send", async () => {
  m.view.mode = "REQUEST"; m.view.request = "INCOMING";
  let accept!: () => void;
  m.relationship.mockImplementation(() => new Promise<undefined>((resolve) => { accept = () => resolve(undefined); }));
  const calls = admissions();
  await open();
  fireEvent.change(field(), { target: { value: "Reply" } });
  const button = sendButton();
  // The first activation starts the accept and empties the field. The second
  // lands while that round trip is still in flight and is ignored, not queued;
  // its words stay in the field.
  act(() => {
    button.click();
    fireEvent.change(field(), { target: { value: "Reply again" } });
    button.click();
  });
  expect(m.relationship).toHaveBeenCalledTimes(1);
  expect(m.text).not.toHaveBeenCalled();
  expect(field()).toHaveProperty("value", "Reply again");

  await act(async () => { accept(); });
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  expect(m.text.mock.calls[0]?.[3]).toBe("Reply");
  expect(m.relationship).toHaveBeenCalledTimes(1);

  act(() => calls[0]?.admitted());
  // The second press was not queued behind the accepted reply.
  expect(m.text).toHaveBeenCalledTimes(1);

  await act(async () => { button.click(); });
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  expect(m.text.mock.calls[1]?.[3]).toBe("Reply again");
  // The accepted request is reused instead of being accepted again.
  expect(m.relationship).toHaveBeenCalledTimes(1);
  await act(async () => { calls[0]?.finish("saved"); calls[1]?.finish("saved"); });
});

it("releases the admission latch after a rejection so a later deliberate send works", async () => {
  m.text.mockRejectedValueOnce(new Error("admission failed")).mockResolvedValueOnce("saved");
  await open();
  fireEvent.change(field(), { target: { value: "Failed once" } });
  fireEvent.click(sendButton());
  await screen.findByText("Your message was not sent. Tap Retry on it.");
  fireEvent.change(field(), { target: { value: "A new message" } });
  fireEvent.click(sendButton());
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  expect(m.text.mock.calls[1]?.[3]).toBe("A new message");
});

it("ignores a doubled sticker pick while a text admission owns the composer", async () => {
  localStorage.setItem(EXPRESSION_RECENTS_KEY, JSON.stringify([{
    type: "klipy", key: "klipy:stickers:sticker-a",
    item: { kind: "stickers", slug: "sticker-a", title: STICKER,
      mediaUrl: "https://klipy.com/a.gif", previewUrl: "https://klipy.com/a.png" },
  }]));
  const admission = deferAdmission();
  await open();
  fireEvent.change(field(), { target: { value: "In flight" } });
  fireEvent.click(sendButton());
  expect(m.text).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
  const recent = screen.getByRole("button", { name: `Recent ${STICKER}` });
  act(() => { recent.click(); recent.click(); });
  expect(m.text).toHaveBeenCalledTimes(1);

  await act(async () => { admission.admitted()(); admission.finish("saved"); });
  // The later deliberate pick is a new message, not blocked by the old latch.
  fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
  fireEvent.click(screen.getByRole("button", { name: `Recent ${STICKER}` }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
});

it("defers a document pick's upload until the composer is free", async () => {
  const admission = deferAdmission();
  await open();
  fireEvent.change(field(), { target: { value: "In flight" } });
  fireEvent.click(sendButton());
  // The pick is local work: it stages a chip but uploads nothing while the
  // text admission still owns the composer, and a Send press in that window is
  // ignored rather than queued.
  fireEvent.change(screen.getByLabelText("Choose documents or audio"), {
    target: { files: [new File(["notes"], "notes.txt", { type: "text/plain" })] },
  });
  await act(async () => undefined);
  expect(m.upload).not.toHaveBeenCalled();
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(document.querySelectorAll(".fb-chat-photo-slot")).toHaveLength(1);
  fireEvent.click(sendButton());
  await act(async () => undefined);
  expect(m.upload).not.toHaveBeenCalled();
  expect(m.text).toHaveBeenCalledTimes(1);

  await act(async () => { admission.admitted()(); admission.finish("saved"); });
  // After the admission settles the staged chip is a deliberate new send.
  fireEvent.click(sendButton());
  await waitFor(() => expect(m.upload).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  expect(m.text.mock.calls[1]?.[3]).toBe("norfold-file:mock");
});

it("drops an admission callback that arrives after the thread has left", async () => {
  const admission = deferAdmission();
  const rendered = await open();
  fireEvent.change(field(), { target: { value: "Leaving" } });
  fireEvent.click(sendButton());
  expect(m.text).toHaveBeenCalledTimes(1);
  rendered.unmount();
  expect(() => act(() => admission.admitted()())).not.toThrow();
});

it("does not settle a previous account's send into a reused thread", async () => {
  const admission = deferAdmission();
  const rendered = render(ownedThread("account"));
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
  expect(screen.getByText(/which report you’re asking about/)).toBeTruthy();
  fireEvent.change(field(), { target: { value: "First" } });
  fireEvent.click(sendButton());
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(m.text.mock.calls[0]?.[4]).toBe(REPORT_ID);

  // The shell keys the session by account, so a real switch remounts; this
  // proves the fence that must hold if one instance ever serves the next
  // account. Either way the previous account's late result may not touch the
  // draft, notice, reply or report context now on screen.
  m.chat.accountId = "account-2";
  rendered.rerender(ownedThread("account-2"));
  // The old account's words were cleared at admission; this is the new
  // account's own draft, and the late result must not replace it.
  fireEvent.change(field(), { target: { value: "New account draft" } });

  act(() => admission.admitted()());
  await act(async () => admission.finish({ id: "saved", viewStale: true }));

  expect(m.text).toHaveBeenCalledTimes(1);
  expect(field()).toHaveProperty("value", "New account draft");
  expect(screen.queryByText(/view may be out of date/i)).toBeNull();
  expect(screen.queryByText("Your message was not sent. Tap Retry on it.")).toBeNull();
  expect(screen.getByText(/which report you’re asking about/)).toBeTruthy();
});

it("reports a stale view after a deferred refresh without inviting a resend", async () => {
  const admission = deferAdmission();
  await open();
  fireEvent.change(field(), { target: { value: "Committed" } });
  fireEvent.click(sendButton());
  await act(async () => { admission.admitted()(); admission.finish({ id: "saved", viewStale: true }); });
  expect(field()).toHaveProperty("value", "");
  expect(screen.getByText(/view may be out of date/i)).toBeTruthy();
  expect(screen.queryByText("Not sent")).toBeNull();
  expect(m.text).toHaveBeenCalledTimes(1);
});

it("shows the runtime's fixed ready-state failure with recovery without failing a saved message", async () => {
  m.messages = [{ id: "sent", conversationId: "chat", authorId: "account", recipientId: "peer",
    body: "Already sent", messageType: "TEXT", server: { sequence: 1 } }];
  m.chat.error = "Some messages could not send. Try again.";
  const rendered = await open();
  expect(screen.getByText("Some messages could not send. Try again.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  // A sync failure is a status line, never a relabel of the accepted bubble.
  expect(screen.getAllByLabelText("Sent").length).toBeGreaterThan(0);
  expect(screen.queryByText("Not sent")).toBeNull();
  expect(screen.queryByText(/admission failed/i)).toBeNull();

  m.chat.error = null;
  rendered.rerender(thread());
  expect(screen.queryByText("Some messages could not send. Try again.")).toBeNull();
});
