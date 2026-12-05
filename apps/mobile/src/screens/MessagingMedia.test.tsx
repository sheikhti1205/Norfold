// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { Connections, MessagingThread, presentationProjection, replyPreview } from "./Messaging";
import type { ConversationProjection } from "../services/messaging/conversationIndex";
import { ConversationInfo } from "../components/ConversationInfo";
import { LiveRegion } from "../components/LiveRegion";
import { MessagingRestoration } from "../components/MessagingRestoration";
import { Capacitor } from "@capacitor/core";
import { PhotoUnavailableError } from "../services/messaging/mediaTransport";
import type { MessagingThreadSync } from "../services/messaging/runtime";
import { Blob as NodeBlob } from "node:buffer";
import { webcrypto } from "node:crypto";
import { sha256Hex } from "../services/messaging/media";
import { EXPRESSION_RECENTS_KEY } from "../services/expressionRecents";
import { clearAllConversationDrafts } from "../services/conversationDrafts";
import { buildGif, buildPng } from "../services/media/__fixtures__/synthetic";
import { sniffImage } from "../services/media/importImage";

const m = vi.hoisted(() => {
  const view = { mode: "CONNECTED", request: "OUTGOING", ownBlocked: false, ownMuted: false, epoch: "relationship-a", revision: 1, pinnedMessageIds: [] as string[] };
  return { view, watch: vi.fn(), chat: { accountId: "account", status: "ready", revision: 1,
    threadSync: { conversationId: "chat", mode: "ready", missing: 0 } as MessagingThreadSync | null,
    restoration: null as { source: "backup" | "history"; missing: number } | null,
    conversations: [{ conversationId: "chat", peerId: "peer", cachedProjection: view }], currentProjections: { chat: view },
    displayProjections: undefined as Record<string, ConversationProjection | typeof view> | null | undefined },
    messages: [] as unknown[], media: [] as unknown[], outbox: [] as unknown[], cached: null as null | { messages: unknown[]; media: unknown[]; outbox: unknown[] }, threadRead: vi.fn(),
    voice: vi.fn(), location: vi.fn(), mute: vi.fn(), pin: vi.fn(), prepare: vi.fn(), relationship: vi.fn(), text: vi.fn(), send: vi.fn(), read: vi.fn(), download: vi.fn(), remove: vi.fn(), recover: vi.fn(), retry: vi.fn(), receipt: vi.fn(), observe: vi.fn(), refresh: vi.fn(), choose: vi.fn(), import: vi.fn(), file: vi.fn(), upload: vi.fn(), removeFile: vi.fn(), exportPhoto: vi.fn(),
    holdIds: vi.fn(async () => [] as string[]), hold: vi.fn(async (): Promise<Record<string, unknown> | null> => null), purgeHold: vi.fn(async () => undefined),
    report: vi.fn(async (_input: unknown, _signal?: AbortSignal) => ({ reportId: "receipt" })) };
});
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "account" } }) }));
vi.mock("../services/accountLabels", () => ({ fetchAccountIdentities: async () => new Map([
  ["localized-peer", { id: "localized-peer", username: "rowan", displayName: "Rowan Lee" }],
  ["peer", { id: "peer", username: "peer" }],
]), readCachedAccountIdentities: () => new Map() }));
vi.mock("../services/people", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/people")>()),
  searchPeople: async () => ({ items: [], nextCursor: null }),
}));
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => m.chat }));
vi.mock("../services/messaging/runtime", () => ({ getCachedMessagingThreadState: () => m.cached, watchMessagingThread: m.watch, sendMessagingVoice: m.voice, sendMessagingLocation: m.location, setMessagingMuted: m.mute, pinMessagingMessage: m.pin, readMessagingThreadState: () => m.threadRead(), fetchMessagingReceiptView: m.receipt, observeMessagingReceipt: m.observe, markMessagingConversationRead: async () => {}, refreshMessaging: m.refresh, sendMessagingText: m.text, sendMessagingMedia: m.send, readMessagingMedia: m.read, downloadMessagingMedia: m.download, changeMessagingRelationship: m.relationship, clearMessagingConversation: async () => {}, removeMessagingMessage: m.remove, recoverMessagingText: m.recover, retryMessagingMessage: m.retry, readMessagingUnsentHoldIds: m.holdIds, readMessagingUnsentHold: m.hold, purgeMessagingUnsentHold: m.purgeHold }));
vi.mock("../services/messaging/preparePhoto", () => ({ prepareMessagingPhoto: m.prepare }));
vi.mock("../services/chatFileExport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/chatFileExport")>()),
  saveChatPhoto: m.exportPhoto,
}));
vi.mock("../services/messaging/files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/messaging/files")>()),
  uploadChatFile: m.upload,
  removeChatFile: m.removeFile,
}));
vi.mock("../services/moderation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/moderation")>()),
  submitReport: (input: unknown, signal?: AbortSignal) => m.report(input, signal),
}));
vi.mock("../services/media/nativeMedia", () => ({ chooseNativeImages: m.choose, importNativeImageUri: m.import, importedImageToFile: m.file }));
// The chat list mounts the optional BackupPrompt. These are list privacy and
// badge contracts, not backup integration, so keep the real Drive grant, key,
// upload ticker and runtime lease out of the render entirely. `null` is the
// honest "no prompt" answer: a real decision returns it whenever no account is
// eligible to back up.
vi.mock("../services/messaging/backupRuntime", () => ({
  driveBackup: () => ({ promptDecision: () => null }),
  startDriveBackup: () => () => undefined,
  clearDriveBackup: () => undefined,
}));
beforeEach(() => { vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => "blob:test"), revokeObjectURL: vi.fn() })); m.view.mode = "CONNECTED"; m.view.ownBlocked = false; m.chat.revision = 1; m.chat.restoration = null; m.messages = []; m.media = []; m.outbox = []; m.prepare.mockReset(); m.send.mockReset(); m.read.mockReset().mockResolvedValue(null); m.download.mockReset().mockResolvedValue(undefined); m.remove.mockReset().mockResolvedValue(undefined); m.recover.mockReset().mockResolvedValue(undefined); m.receipt.mockReset().mockResolvedValue({ context: "authority", readIds: [] }); m.observe.mockReset().mockResolvedValue(true); m.refresh.mockReset().mockResolvedValue(undefined);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, bottom: 200, right: 200, width: 200, height: 200, toJSON: () => ({}) });
  m.choose.mockReset(); m.import.mockReset(); m.file.mockReset();
  m.retry.mockReset().mockResolvedValue(undefined);
  m.upload.mockReset();
  m.removeFile.mockReset().mockResolvedValue(undefined);
  m.exportPhoto.mockReset().mockResolvedValue({ status: "saved", location: "downloads" });
  m.text.mockReset().mockResolvedValue("saved");
  m.location.mockReset().mockResolvedValue("shared"); m.chat.accountId = "account";
  m.relationship.mockReset().mockResolvedValue(undefined);
  m.mute.mockReset().mockResolvedValue(undefined); m.view.ownMuted = false; m.chat.status = "ready";
  m.pin.mockReset().mockResolvedValue(undefined); m.view.pinnedMessageIds = [];
  m.view.epoch = "relationship-a"; m.view.revision = 1; m.chat.currentProjections = { chat: m.view };
  m.chat.displayProjections = undefined;
  m.chat.conversations = [{ conversationId: "chat", peerId: "peer", cachedProjection: m.view }];
  m.chat.threadSync = { conversationId: "chat", mode: "ready", missing: 0 };
  m.watch.mockReset().mockReturnValue(() => {});
  m.cached = null;
  m.holdIds.mockReset().mockImplementation(async () => []);
  m.hold.mockReset().mockImplementation(async () => null);
  m.purgeHold.mockReset().mockImplementation(async () => undefined);
  m.report.mockReset().mockImplementation(async () => ({ reportId: "receipt" }));
  m.threadRead.mockReset().mockImplementation(async () => ({ messages: m.messages, outbox: m.outbox, media: m.media }));
  // The draft map is module state: a draft left behind by an earlier test would
  // mount a non-empty composer, and only an empty draft offers the microphone.
  clearAllConversationDrafts();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.removeItem(EXPRESSION_RECENTS_KEY); });

it("replaces the composer with recording/review, resumes, and sends only the finalized note", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  // Node's Blob returns a Node-realm buffer; the browser boundary correctly
  // requires this realm's ArrayBuffer. Keep the fake browser-shaped too.
  class BrowserBlob extends NodeBlob {
    override async arrayBuffer(): Promise<ArrayBuffer> {
      const source = await super.arrayBuffer();
      const result = new ArrayBuffer(source.byteLength);
      new Uint8Array(result).set(new Uint8Array(source));
      return result;
    }
  }
  vi.stubGlobal("Blob", BrowserBlob);
  vi.stubGlobal("crypto", webcrypto);
  await expect(sha256Hex(await new Blob(["audio"]).arrayBuffer())).resolves.toHaveLength(64);
  const track = { enabled: true, readyState: "live", stop: vi.fn() };
  vi.stubGlobal("navigator", { userAgent: navigator.userAgent, mediaDevices: {
    getUserMedia: async () => ({ getTracks: () => [track] }),
  } });
  class Recorder {
    static isTypeSupported() { return true; }
    mimeType = "audio/webm";
    state = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    start() { this.state = "recording"; }
    pause() { this.state = "paused"; }
    resume() { this.state = "recording"; }
    requestData() { this.ondataavailable?.({ data: new Blob(["audio"]) }); }
    stop() { this.state = "inactive"; this.ondataavailable?.({ data: new Blob(["trailer"]) }); this.onstop?.(); }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  m.voice.mockReset().mockResolvedValue("voice-saved");
  await open();
  startVoiceCapture();
  await screen.findByRole("button", { name: "Pause recording" });
  expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
  now += 3_000;
  fireEvent.click(screen.getByRole("button", { name: "Pause recording" }));
  fireEvent.click(await screen.findByRole("button", { name: "Resume recording" }));
  now += 2_000;
  fireEvent.click(screen.getByRole("button", { name: "Pause recording" }));
  fireEvent.click(await screen.findByRole("button", { name: "Send voice message" }));
  await waitFor(() => expect(m.voice).toHaveBeenCalledOnce());
  expect(m.voice.mock.calls[0]?.[3]).toMatchObject({ durationMs: 5_000, byteSize: 17 });
  expect(track.stop).toHaveBeenCalled();
});

/** A browser-shaped recorder whose trailer or stop event can be withheld to hold
 *  the "pausing" phase, or the finalize itself, open as a slow container flush
 *  does on a real device. */
function fakeVoiceRecorder(options: { deferTrailer?: boolean; deferStop?: boolean } = {}) {
  class BrowserBlob extends NodeBlob {
    override async arrayBuffer(): Promise<ArrayBuffer> {
      const source = await super.arrayBuffer();
      const result = new ArrayBuffer(source.byteLength);
      new Uint8Array(result).set(new Uint8Array(source));
      return result;
    }
  }
  vi.stubGlobal("Blob", BrowserBlob);
  vi.stubGlobal("crypto", webcrypto);
  const track = { enabled: true, readyState: "live", stop: vi.fn() };
  vi.stubGlobal("navigator", { userAgent: navigator.userAgent, mediaDevices: {
    getUserMedia: async () => ({ getTracks: () => [track] }),
  } });
  class Recorder {
    static isTypeSupported() { return true; }
    /** The one recorder the app constructs, kept on the fake itself so the
     *  harness can drive its trailer and stop without aliasing `this`. */
    static latest: Recorder | null = null;
    mimeType = "audio/webm";
    state = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    constructor() { Recorder.latest = this; }
    start() { this.state = "recording"; }
    pause() { this.state = "paused"; }
    resume() { this.state = "recording"; }
    requestData() { if (!options.deferTrailer) this.ondataavailable?.({ data: new Blob(["audio"]) }); }
    // The stop is delivered in one place, so a test can hold it open and see what
    // the strip offers while the container is still settling.
    deliverStop() { this.ondataavailable?.({ data: new Blob(["trailer"]) }); this.onstop?.(); }
    stop() { this.state = "inactive"; if (!options.deferStop) this.deliverStop(); }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  return {
    track,
    deliver: () => Recorder.latest?.ondataavailable?.({ data: new Blob(["audio"]) }),
    deliverStop: () => Recorder.latest?.deliverStop(),
  };
}
it("keeps the measured capture clock while the preview is still settling", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const recorder = fakeVoiceRecorder({ deferTrailer: true });
  m.voice.mockReset().mockResolvedValue("voice-saved");
  await open();
  startVoiceCapture();
  await screen.findByRole("button", { name: "Pause recording" });
  now += 3_000;
  // Let the recorder publish its measured capture first, exactly as its 200 ms
  // tick does on a device; the pause itself carries no clock of its own.
  await act(async () => { await new Promise((done) => setTimeout(done, 250)); });
  fireEvent.click(screen.getByRole("button", { name: "Pause recording" }));
  // Pausing has no clock of its own. The last measured capture time must stay
  // on screen instead of flashing back to 0:00 while the trailer arrives.
  expect(await screen.findByText("0:03")).toBeTruthy();
  expect(screen.getByRole("group", { name: "Recording voice message" })).toBeTruthy();
  await act(async () => { recorder.deliver(); });
  expect(await screen.findByRole("group", { name: "Voice message ready" })).toBeTruthy();
  // Review opens at the start of the take: 0:00 elapsed, with the recorded
  // length still named as what is left to play.
  const ready = screen.getByRole("group", { name: "Voice message ready" });
  expect(ready.querySelector(".fb-chat-voice-time")?.textContent).toBe("0:00");
  expect(ready.querySelector(".fb-chat-voice-remaining")?.textContent).toBe("0:03 left");
  expect(m.voice).not.toHaveBeenCalled();
});
it("stops at the five-minute ceiling for review instead of sending", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  fakeVoiceRecorder();
  m.voice.mockReset().mockResolvedValue("voice-saved");
  await open();
  startVoiceCapture();
  await screen.findByRole("button", { name: "Pause recording" });
  now += 300_000;
  fireEvent.click(screen.getByRole("button", { name: "Pause recording" }));
  await screen.findByRole("group", { name: "Voice message ready" });
  expect(screen.getByText("5:00 left")).toBeTruthy();
  // The ceiling stops the take; it never sends it.
  expect(screen.getByText(/5-minute limit reached/i)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Send voice message" }) as HTMLButtonElement).disabled).toBe(false);
  expect(m.voice).not.toHaveBeenCalled();
});
it("locks the strip behind a send that starts while the take is still open", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const recorder = fakeVoiceRecorder({ deferStop: true });
  m.voice.mockReset().mockResolvedValue("voice-saved");
  await open();
  startVoiceCapture();
  await screen.findByRole("button", { name: "Pause recording" });
  now += 3_000;
  // Send works during the take: one press stops what has been recorded so far.
  fireEvent.click(screen.getByRole("button", { name: "Send voice message" }));
  // Until that take settles, the send owns the note. Pause, discard and a second
  // send are unavailable, so no press can throw away or fork the take that is
  // already being finalized, and the strip says what is happening.
  const sending = await screen.findByRole("button", { name: "Sending voice message" });
  expect((sending as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Pause recording" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Discard recording" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("group", { name: "Recording voice message" }).getAttribute("aria-busy")).toBe("true");
  expect(m.voice).not.toHaveBeenCalled();
  await act(async () => { recorder.deliverStop(); });
  await waitFor(() => expect(m.voice).toHaveBeenCalledTimes(1));
  // The press that owned the note is the only one that sent it, and the strip
  // leaves the screen once the note is admitted.
  await waitFor(() => expect(screen.queryByRole("group", { name: "Recording voice message" })).toBeNull());
});

/**
 * One browser-shaped audio element for the real transcript player. It exposes
 * only the clock and the events the owner actually listens for, so these
 * regressions exercise the bubble seam (`currentId`) instead of a mocked player.
 */
function fakeVoiceAudio(durationSeconds = 3) {
  class FakeAudio {
    static latest: FakeAudio | null = null;
    preload = "";
    src = "";
    currentTime = 0;
    playbackRate = 1;
    paused = true;
    private readonly listeners = new Map<string, Set<() => void>>();
    constructor() { FakeAudio.latest = this; }
    get duration() { return durationSeconds; }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    load() { /* released */ }
    removeAttribute() { this.src = ""; }
    addEventListener(type: string, listener: () => void) {
      const set = this.listeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      this.listeners.set(type, set);
    }
    removeEventListener(type: string, listener: () => void) { this.listeners.get(type)?.delete(listener); }
    fire(type: "timeupdate" | "ended" | "error" | "loadedmetadata") {
      for (const listener of this.listeners.get(type) ?? []) listener();
    }
  }
  vi.stubGlobal("Audio", FakeAudio);
  return FakeAudio;
}
/** A decoded AudioBuffer whose length the caller chooses before each first
 *  play; the peaks are non-uniform so a real waveform is proved, not invented. */
function fakeVoiceDecode() {
  class FakeBuffer {
    duration: number;
    numberOfChannels = 1;
    constructor(seconds: number) { this.duration = seconds; }
    getChannelData() {
      const data = new Float32Array(64);
      for (let index = 0; index < data.length; index += 1) data[index] = ((index * 7) % 11) / 11;
      return data;
    }
  }
  class FakeContext {
    static seconds = 3;
    async decodeAudioData() { return new FakeBuffer(FakeContext.seconds); }
    async close() { /* closed */ }
  }
  vi.stubGlobal("AudioContext", FakeContext);
  return { setSeconds: (seconds: number) => { FakeContext.seconds = seconds; } };
}
function voiceRow(id: string, sequence: number) {
  return { id, conversationId: "chat", authorId: "peer", recipientId: "account", body: "",
    messageType: "VOICE", createdAt: 1_000 * sequence, server: { eventId: `event-${id}`, sequence } };
}
function voiceAttachment(id: string, durationMs: number) {
  return { id: `voice-${id}`, messageId: id, direction: "IN", state: "READY",
    width: 1, height: 1, mime: "audio/webm", durationMs, expiresAt: null };
}
function voiceRemaining(row: HTMLElement): string | null {
  return row.querySelector(".fb-chat-voice-duration")?.textContent ?? null;
}
/** The recorder panel's two clocks (elapsed + remaining), which the delivered
 *  bubble no longer has: it shows one decoded countdown. */
function voiceClock(panel: HTMLElement) {
  return {
    elapsed: panel.querySelector(".fb-chat-voice-time")?.textContent,
    left: panel.querySelector(".fb-chat-voice-remaining")?.textContent,
  };
}

it("keeps a paused voice bubble on its own stopped clock instead of zeroing it", async () => {
  m.messages = [voiceRow("message-a", 1)];
  m.media = [voiceAttachment("message-a", 3_000)];
  m.read.mockResolvedValue(new ArrayBuffer(1));
  const Audio = fakeVoiceAudio();
  fakeVoiceDecode().setSeconds(3);
  await open();
  const play = await screen.findByRole("button", { name: "Play voice message" });
  await waitFor(() => expect((play as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(play);
  await act(async () => {});
  const row = document.querySelector<HTMLElement>('[data-chat-message="message-a"]')!;
  // The countdown appears when the decoded length lands, never as a 0:00 guess.
  await waitFor(() => expect(voiceRemaining(row)).toBe("0:03"));
  Audio.latest!.currentTime = 1.4;
  await act(async () => { Audio.latest!.fire("timeupdate"); });
  expect(voiceRemaining(row)).toBe("0:01");
  fireEvent.click(screen.getByRole("button", { name: "Pause voice message" }));
  await act(async () => {});
  // The element still holds this note after pause, so the stopped position
  // stays on screen instead of flashing back to 0:00.
  expect(voiceRemaining(row)).toBe("0:01");
  expect(screen.getByRole("button", { name: "Play voice message" })).toBeTruthy();
});

it("rests the countdown at 0:00 when the note ends", async () => {
  m.messages = [voiceRow("message-a", 1)];
  m.media = [voiceAttachment("message-a", 3_000)];
  m.read.mockResolvedValue(new ArrayBuffer(1));
  const Audio = fakeVoiceAudio();
  fakeVoiceDecode().setSeconds(3);
  await open();
  const play = await screen.findByRole("button", { name: "Play voice message" });
  await waitFor(() => expect((play as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(play);
  await act(async () => {});
  const row = document.querySelector<HTMLElement>('[data-chat-message="message-a"]')!;
  await waitFor(() => expect(voiceRemaining(row)).toBe("0:03"));
  Audio.latest!.currentTime = 3;
  await act(async () => { Audio.latest!.fire("timeupdate"); });
  await act(async () => { Audio.latest!.fire("ended"); });
  // Ended is not reset: the note stays current, so the countdown rests at 0:00
  // instead of jumping back to the full length.
  expect(voiceRemaining(row)).toBe("0:00");
  expect(screen.getByRole("button", { name: "Play voice message" })).toBeTruthy();
});

it("keeps each voice bubble on its own clock while another note plays", async () => {
  m.messages = [voiceRow("message-a", 1), voiceRow("message-b", 2)];
  m.media = [voiceAttachment("message-a", 3_000), voiceAttachment("message-b", 4_000)];
  m.read.mockResolvedValue(new ArrayBuffer(1));
  const Audio = fakeVoiceAudio();
  const decode = fakeVoiceDecode();
  decode.setSeconds(3);
  await open();
  const plays = await screen.findAllByRole("button", { name: "Play voice message" });
  await waitFor(() => expect(plays.every((button) => !(button as HTMLButtonElement).disabled)).toBe(true));
  fireEvent.click(plays[0]!);
  await act(async () => {});
  const first = document.querySelector<HTMLElement>('[data-chat-message="message-a"]')!;
  const second = document.querySelector<HTMLElement>('[data-chat-message="message-b"]')!;
  await waitFor(() => expect(voiceRemaining(first)).toBe("0:03"));
  Audio.latest!.currentTime = 2;
  await act(async () => { Audio.latest!.fire("timeupdate"); });
  expect(voiceRemaining(first)).toBe("0:01");
  // The second note takes the one element. The first bubble keeps its own last
  // position instead of reading the new note's zero.
  decode.setSeconds(4);
  fireEvent.click(screen.getByRole("button", { name: "Play voice message" }));
  await act(async () => {});
  await waitFor(() => expect(voiceRemaining(second)).toBe("0:04"));
  expect(voiceRemaining(first)).toBe("0:01");
});

/**
 * jsdom has no IntersectionObserver, so the transcript's gates read at once.
 * This stub keeps the observer and its options so a test drives the entry
 * itself, the way a real viewport would.
 */
function captureIntersections() {
  class CapturingObserver {
    static instances: CapturingObserver[] = [];
    readonly options: IntersectionObserverInit | undefined;
    constructor(readonly callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.options = options;
      CapturingObserver.instances.push(this);
    }
    observe() { /* the test decides when it intersects */ }
    unobserve() { /* nothing is scoped in these cases */ }
    disconnect() { /* the gate disconnects itself once it fires */ }
    takeRecords(): IntersectionObserverEntry[] { return []; }
  }
  vi.stubGlobal("IntersectionObserver", CapturingObserver);
  return CapturingObserver;
}

it("does not read a voice note's bytes until it is near the viewport", async () => {
  m.messages = [voiceRow("message-a", 1)];
  m.media = [voiceAttachment("message-a", 3_000)];
  m.read.mockResolvedValue(new ArrayBuffer(1));
  const Observer = captureIntersections();
  await open();
  // The row mounts its single gate with the shared photo threshold.
  await screen.findByRole("button", { name: "Play voice message" });
  const gate = Observer.instances.find((instance) => instance.options?.rootMargin === "600px 0px");
  expect(gate).toBeTruthy();
  expect(m.read).not.toHaveBeenCalled();
  // Nothing is being read, so the bubble never says it is loading.
  expect(screen.queryByText("Voice loading…")).toBeNull();
  await act(async () => {
    gate!.callback([{ isIntersecting: true } as IntersectionObserverEntry], gate as unknown as IntersectionObserver);
  });
  await waitFor(() => expect(m.read).toHaveBeenCalledTimes(1));
});
it("reads and starts a voice note below the viewport on one press", async () => {
  m.messages = [voiceRow("message-a", 1)];
  m.media = [voiceAttachment("message-a", 3_000)];
  m.read.mockResolvedValue(new ArrayBuffer(1));
  fakeVoiceAudio();
  captureIntersections();
  await open();
  // The gate has not fired, so the player must still be pressable: the press is
  // what asks for the bytes, and the note starts without a second tap.
  const play = await screen.findByRole("button", { name: "Play voice message" });
  expect(m.read).not.toHaveBeenCalled();
  expect((play as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(play);
  await waitFor(() => expect(m.read).toHaveBeenCalledTimes(1));
  await screen.findByRole("button", { name: "Pause voice message" });
});

it("keeps the review clock after a paused preview instead of zeroing the take", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  fakeVoiceRecorder();
  const Audio = fakeVoiceAudio();
  fakeVoiceDecode().setSeconds(4);
  m.voice.mockReset().mockResolvedValue("voice-saved");
  m.messages = [voiceRow("message-voiceclock", 1)];
  m.media = [voiceAttachment("message-voiceclock", 4_000)];
  m.read.mockResolvedValue(new ArrayBuffer(1));
  await open();
  startVoiceCapture();
  await screen.findByRole("button", { name: "Pause recording" });
  now += 3_000;
  fireEvent.click(screen.getByRole("button", { name: "Pause recording" }));
  const panel = await screen.findByRole("group", { name: "Voice message ready" });
  expect(voiceClock(panel)).toEqual({ elapsed: "0:00", left: "0:03 left" });
  const preview = within(panel).getByRole("button", { name: "Play voice preview" });
  await waitFor(() => expect((preview as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(preview);
  await act(async () => {});
  Audio.latest!.currentTime = 1.2;
  await act(async () => { Audio.latest!.fire("timeupdate"); });
  expect(voiceClock(panel)).toEqual({ elapsed: "0:01", left: "0:02 left" });
  fireEvent.click(within(panel).getByRole("button", { name: "Pause voice preview" }));
  await act(async () => {});
  // The take still owns the element while paused, so its clock holds.
  expect(voiceClock(panel)).toEqual({ elapsed: "0:01", left: "0:02 left" });
  const delivered = document.querySelector<HTMLElement>('[data-chat-message="message-voiceclock"]')!;
  const deliveredPlay = screen.getByRole("button", { name: "Play voice message" });
  await waitFor(() => expect((deliveredPlay as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(deliveredPlay);
  await act(async () => {});
  // A delivered note now holds the element. The review take keeps its own
  // clock instead of folding to the stranger's zero.
  expect(voiceClock(panel)).toEqual({ elapsed: "0:01", left: "0:02 left" });
  await waitFor(() => expect(voiceRemaining(delivered)).toBe("0:04"));
  expect(m.voice).not.toHaveBeenCalled();
});

it("collapses desktop conversation details without replacing the transcript or draft", async () => {
  localStorage.clear();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(960);
  sentText();
  await open();
  const details = screen.getByRole("complementary", { name: "Conversation info" });
  expect(within(details).getByRole("button", { name: "Search chat" })).toBeTruthy();
  // The profile row keeps the conversation context the profile page
  // revalidates, so it lands on the private sections instead of the
  // public-only profile.
  const profileLink = await within(details).findByRole("link", { name: "View profile" });
  expect(profileLink.getAttribute("href")).toBe("/u/peer?conversation=chat");
  const field = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(field, { target: { value: "Keep this draft" } });
  const transcript = screen.getByRole("list", { name: "Messages" });
  const toggle = screen.getByRole("button", { name: "Hide conversation details" });
  toggle.focus(); fireEvent.click(toggle);
  expect(screen.queryByRole("complementary", { name: "Conversation info" })).toBeNull();
  expect(screen.getByRole("list", { name: "Messages" })).toBe(transcript);
  expect(field).toHaveProperty("value", "Keep this draft");
  expect(document.activeElement).toBe(toggle);
  fireEvent.click(screen.getByRole("button", { name: "Show conversation details" }));
  const opened = screen.getByRole("complementary", { name: "Conversation info" });
  const search = within(opened).getByRole("button", { name: "Search chat" });
  search.focus(); fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(document.activeElement).toBe(toggle);
  localStorage.clear();
});

it("remembers only the desktop details habit and reflows to compact options without losing focus or draft", async () => {
  localStorage.clear();
  let width = 960;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  const first = await open();
  fireEvent.click(screen.getByRole("button", { name: "Hide conversation details" }));
  first.unmount();
  await open();
  expect(screen.queryByRole("complementary")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show conversation details" }));
  const field = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(field, { target: { value: "Preserved through reflow" } });
  within(screen.getByRole("complementary")).getByRole("button", { name: "Search chat" }).focus();
  width = 320; fireEvent(window, new Event("resize"));
  expect(screen.queryByRole("complementary")).toBeNull();
  const options = screen.getByRole("button", { name: "Conversation options" });
  expect(document.activeElement).toBe(options);
  expect(field).toHaveProperty("value", "Preserved through reflow");
  fireEvent.click(options);
  expect(within(screen.getByRole("dialog", { name: "Conversation info" })).getByRole("button", { name: "Search chat" })).toBeTruthy();
  localStorage.clear();
});

it("uses the compact details sheet when enlarged text makes a third pane unreadable", async () => {
  localStorage.clear();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(960);
  await open();
  expect(screen.getByRole("complementary")).toBeTruthy();
  document.documentElement.style.fontSize = "32px";
  try {
    await waitFor(() => expect(screen.queryByRole("complementary")).toBeNull());
    expect(screen.getByRole("button", { name: "Conversation options" })).toBeTruthy();
  } finally { document.documentElement.style.fontSize = ""; localStorage.clear(); }
});

async function open() {
  const rendered = render(thread());
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
  return rendered;
}

/** The attachment shortcuts are sticky: expand only when the disclosure is folded. */
function openAttachments() {
  const disclosure = screen.getByRole("button", { name: "Add attachment" });
  if (disclosure.getAttribute("aria-expanded") !== "true") fireEvent.click(disclosure);
  return screen.getByRole("group", { name: "Add attachment" });
}

/** The composer's one attachment control opens every real capability. */
function chooseAttachment(name: string) {
  fireEvent.click(within(openAttachments()).getByRole("button", { name }));
}

/** Recording is the composer's own control, and it is offered only while the draft is empty. */
function startVoiceCapture() {
  fireEvent.click(screen.getByRole("button", { name: "Record voice message" }));
}

it("shows a pending outgoing message immediately and offers retry on admission failure", async () => {
  let reject!: (error: Error) => void;
  m.text.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
  await open();
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Instant hello" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect(within(screen.getByRole("list", { name: "Messages" })).getAllByText("Instant hello")).toHaveLength(1);
  // An unsettled send is a clock mark with an sr-only label, never visible prose.
  expect(document.querySelector(".fb-chat-status-sending")).toBeTruthy();
  expect(screen.queryByText("Sending…")).toBeNull();
  await act(async () => reject(new Error("offline")));
  expect(within(screen.getByRole("list", { name: "Messages" })).getAllByText("Instant hello")).toHaveLength(1);
  // The failure is a small alert mark whose meaning is sr-only; Retry stays.
  const failed = document.querySelector(".fb-chat-status-failed")!;
  expect(failed.querySelector(".sr-only")?.textContent).toBe("Not sent");
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  m.text.mockResolvedValueOnce("saved");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  expect(m.text.mock.calls[1]?.[6]).toBe(m.text.mock.calls[0]?.[6]);
  expect(within(screen.getByRole("list", { name: "Messages" })).getAllByText("Instant hello")).toHaveLength(1);
});

it("reconciles the local echo with the durable server row without duplication", async () => {
  let finish!: (value: string) => void;
  m.text.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
  const rendered = await open();
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Reconciled" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  const id = m.text.mock.calls[0]?.[6];
  m.messages = [{ id, conversationId: "chat", authorId: "account", recipientId: "peer",
    body: "Reconciled", messageType: "TEXT", createdAt: Date.now(), server: { eventId: "event", sequence: 1 } }];
  m.chat.revision++;
  rendered.rerender(thread());
  await screen.findByLabelText("Sent");
  expect(document.querySelectorAll(`[data-chat-message="${id}"]`)).toHaveLength(1);
  await act(async () => finish(id));
  expect(within(screen.getByRole("list", { name: "Messages" })).getAllByText("Reconciled")).toHaveLength(1);
});

it("clears an admitted draft and reports a stale view without inviting a resend", async () => {
  m.text.mockResolvedValue({ id: "saved", viewStale: true });
  await open();
  const field = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(field, { target: { value: "Saved once" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(field).toHaveProperty("value", ""));
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/could not be saved/i)).toBeNull();
  expect(screen.getByText(/view may be out of date/i)).toBeTruthy();
});

it("keeps a failed message on screen, restores its words, and retries the same identity", async () => {
  m.text.mockRejectedValueOnce(new Error("admission failed")).mockResolvedValueOnce("saved");
  await open();
  const field = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(field, { target: { value: "Try again" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Your message was not sent. Tap Retry on it.");
  // The field was emptied at admission; a failure with nothing newer in it
  // gives the words back. The bubble also stays with its Retry affordance.
  expect(field).toHaveProperty("value", "Try again");
  expect(within(screen.getByRole("list", { name: "Messages" })).getAllByText("Try again")).toHaveLength(1);
  expect(document.querySelector(".fb-chat-status-failed .sr-only")?.textContent).toBe("Not sent");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  expect(m.text.mock.calls[0]?.[6]).toBe(m.text.mock.calls[1]?.[6]);
  await waitFor(() => expect(screen.queryByText("Not sent")).toBeNull());
});

it("ignores two synchronous sends of the same draft", async () => {
  let finish!: (value: string) => void;
  m.text.mockReturnValue(new Promise<string>(resolve => { finish = resolve; }));
  await open();
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Once" } });
  const button = screen.getByRole("button", { name: "Send message" });
  act(() => { button.click(); button.click(); });
  expect(m.text).toHaveBeenCalledTimes(1);
  await act(async () => finish("saved"));
});

it("preserves a new draft typed while the first send is in flight", async () => {
  let finish!: (value: string) => void;
  m.text.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
  await open();
  const field = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(field, { target: { value: "First" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  fireEvent.change(field, { target: { value: "Second" } });
  await act(async () => finish("saved"));
  expect(field).toHaveProperty("value", "Second");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
});
function RouteState() { return <output data-testid="query">{useLocation().search}</output>; }
function thread(search = "") { return <MemoryRouter initialEntries={[`/connections/chat${search}`]}><LiveRegion /><MessagingRestoration /><Routes><Route path="/connections/:conversationId" element={<><MessagingThread /><RouteState /></>} /></Routes></MemoryRouter>; }

it("leases active thread catch-up without restarting it on snapshot refresh and releases it on close", async () => {
  const detach = vi.fn(); m.watch.mockReturnValue(detach);
  const rendered = await open(); expect(m.watch).toHaveBeenCalledWith("account", "chat");
  m.chat.revision++; rendered.rerender(thread());
  expect(m.watch).toHaveBeenCalledTimes(1);
  rendered.unmount(); expect(detach).toHaveBeenCalledTimes(1);
});
it("saves a new message without waiting for a failed thread refresh", async () => {
  sentText(); const rendered = await open();
  m.chat.threadSync = { conversationId: "chat", mode: "error", missing: null };
  m.chat.status = "offline"; m.chat.currentProjections = null as unknown as typeof m.chat.currentProjections;
  rendered.rerender(thread());
  const field = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(field, { target: { value: "Continue offline" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledWith("account", "chat", "peer", "Continue offline", undefined, undefined, expect.any(String), expect.any(Function)));
  await waitFor(() => expect(field).toHaveProperty("value", ""));
});

it("holds the screen on a blurred restore pop-up while a large gap fills in", async () => {
  sentText(); const rendered = await open();
  const field = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(field, { target: { value: "Keep this draft" } });
  // The sheet's open condition is the runtime's restore lease now, not the gate
  // itself: a blocking gate raises that lease at the same publication, so the
  // test drives the lease the runtime would have published alongside it.
  m.chat.threadSync = { conversationId: "chat", mode: "blocking", missing: 11, reason: "gap" };
  m.chat.restoration = { source: "history", missing: 11 }; rendered.rerender(thread());
  // More than ten missing messages is a restore, not
  // a status line. The reader is held on a non-dismissible pop-up, with the page
  // blurred behind it, until reconciliation publishes its durable result.
  const dialog = screen.getByRole("dialog", { name: "Restoring messages" });
  expect(within(dialog).getByRole("status").textContent).toContain("up to date");
  expect(dialog.closest(".fixed")?.querySelector("[data-testid='bottom-sheet-backdrop']")?.className)
    .toContain("backdrop-blur");
  expect(dialog.closest("[data-restore-source]")?.getAttribute("data-restore-source")).toBe("history");
  expect(dialog.closest("[data-restore-missing]")?.getAttribute("data-restore-missing")).toBe("11");
  expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  m.chat.threadSync = { conversationId: "chat", mode: "ready", missing: 0 }; m.chat.restoration = null;
  rendered.rerender(thread());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveProperty("value", "Keep this draft");
});
it("silently leaves a small harmless gap usable and offers a safe retry only after catch-up fails", async () => {
  m.chat.threadSync = { conversationId: "chat", mode: "soft", missing: 10 };
  const rendered = await open(); const field = screen.getByRole("textbox", { name: "Message" });
  expect(field).toHaveProperty("readOnly", false); expect(screen.queryByText("Updating…")).toBeNull();
  fireEvent.change(field, { target: { value: "Still here" } });
  m.chat.threadSync = { conversationId: "chat", mode: "error", missing: null }; rendered.rerender(thread());
  expect(screen.getByText(/Showing your saved messages/)).toBeTruthy();
  expect(field).toHaveProperty("readOnly", false); expect(field).toHaveProperty("value", "Still here");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(m.refresh).toHaveBeenCalledWith("account");
});
it.each([null, { conversationId: "chat", mode: "checking", missing: null },
  { conversationId: "chat", mode: "blocking", missing: 10, reason: "gap" }])("does not announce routine synchronization %j", async sync => {
  sentText(); m.chat.threadSync = sync as MessagingThreadSync | null;
  await open();
  expect(screen.getByText("Already read")).toBeTruthy();
  expect(screen.queryByText("Updating…")).toBeNull();
  expect(screen.queryByText(/Showing your saved messages/)).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("keeps the rendered transcript visible while the reconciled copy is read", async () => {
  sentText(); const rendered = await open();
  m.chat.threadSync = { conversationId: "chat", mode: "blocking", missing: 1 }; rendered.rerender(thread());
  let finish!: (value: { messages: unknown[]; outbox: unknown[]; media: unknown[] }) => void;
  m.threadRead.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  m.chat.revision = 2; m.chat.threadSync = { conversationId: "chat", mode: "ready", missing: 0, appliedRevision: 2 };
  rendered.rerender(thread());
  // The already-rendered body stays readable instead of blanking behind a lock.
  expect(screen.getByText("Already read")).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "Message" })).toHaveProperty("readOnly", false);
  expect(document.querySelector(".fb-chat-messages")?.hasAttribute("inert")).toBe(false);
  await act(async () => { finish({ messages: [], outbox: [], media: [] }); });
  await waitFor(() => expect(screen.queryByText("Already read")).toBeNull());
});
it("offers retry when a reconciled transcript cannot be read instead of remaining stuck updating", async () => {
  sentText(); const rendered = await open();
  const field = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(field, { target: { value: "Preserve my draft" } });
  m.threadRead.mockRejectedValue(new Error("local read failed"));
  m.chat.revision = 2; m.chat.threadSync = { conversationId: "chat", mode: "ready", missing: 0, appliedRevision: 2 };
  rendered.rerender(thread());
  await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy());
  // A failed local read is recoverable without taking the draft or the history.
  expect(field).toHaveProperty("readOnly", false); expect(field).toHaveProperty("value", "Preserve my draft");
  expect(screen.getByText("Already read")).toBeTruthy();
  m.threadRead.mockResolvedValue({ messages: [], outbox: [], media: [] });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(m.refresh).toHaveBeenCalledWith("account");
  await waitFor(() => expect(screen.queryByText("Already read")).toBeNull());
});

it("keeps the composer usable and preserves newer typing while a text is still being admitted", async () => {
  const admissions: Array<() => void> = [];
  const resolvers: Array<(value: string) => void> = [];
  m.text.mockReset().mockImplementation((...args: unknown[]) => {
    admissions.push(args[7] as () => void);
    return new Promise<string>((resolve) => { resolvers.push(resolve); });
  });
  await open();
  const field = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "First" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  expect(field.disabled).toBe(false);
  fireEvent.change(field, { target: { value: "Second" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  // Typing and editing stay available, but a second activation while the first
  // is uncommitted is ignored, not queued; its words stay in the field.
  expect(m.text).toHaveBeenCalledTimes(1);
  expect(field.value).toBe("Second");
  // The durable callback fires before the blocked view read resolves; only then
  // does the next deliberate send become admissible.
  await act(async () => { admissions[0]!(); });
  expect(field.value).toBe("Second");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  expect(m.text).toHaveBeenLastCalledWith("account", "chat", "peer", "Second", undefined, undefined, expect.any(String), expect.any(Function));
  // The words left the field when the second press was admitted.
  expect(field.value).toBe("");
  // The first view read is still unresolved; the second admission is legitimate.
  await act(async () => { resolvers[0]!("saved"); });
  expect(field.value).toBe("");
  await act(async () => { admissions[1]!(); });
  expect(field.value).toBe("");
  await act(async () => { resolvers[1]!("saved"); });
  expect(screen.queryAllByText("Message saved. Sending.")).toHaveLength(0);
});
it("preserves a newer draft even when its text equals the in-flight admission", async () => {
  let finish!: (value: string) => void;
  m.text.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await open(); const field = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(field, { target: { value: "Same words" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  fireEvent.change(field, { target: { value: "A different thought" } });
  fireEvent.change(field, { target: { value: "Same words" } });
  await act(async () => { finish("saved"); });
  expect(field).toHaveProperty("value", "Same words");
});

it("accepts an incoming request before the reply leaves", async () => {
  // Replying is the recipient's decision: the accept goes through the canonical
  // relationship action first, and the text only leaves after it lands.
  m.view.mode = "REQUEST"; m.view.request = "INCOMING";
  m.chat.currentProjections = { chat: m.view };
  await open();
  const field = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(field, { target: { value: "Happy to help" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.relationship).toHaveBeenCalledWith("account", "chat", "accept"));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  expect(m.relationship.mock.invocationCallOrder[0]).toBeLessThan(m.text.mock.invocationCallOrder[0]!);
  await waitFor(() => expect(field).toHaveProperty("value", ""));
});

function sentText() {
  m.messages = [{ id: "sent", conversationId: "chat", authorId: "account", recipientId: "peer", body: "Already read", messageType: "TEXT", server: { sequence: 1 } }];
}
it("renders an emoji-only message without bubble chrome", async () => {
  m.messages = [{ id: "emoji", conversationId: "chat", authorId: "account", recipientId: "peer", body: "😞", messageType: "TEXT", server: { sequence: 1 } }];
  await open();
  const bubble = document.querySelector('[data-chat-message="emoji"] .fb-chat-message');
  expect(bubble?.className).toContain("fb-chat-message-emoji");
  expect(screen.getByText("😞").className).toContain("fb-chat-emoji-only");
});
it("does not strip the bubble from ordinary text", async () => {
  sentText();
  await open();
  const bubble = document.querySelector('[data-chat-message="sent"] .fb-chat-message');
  expect(bubble?.className).not.toContain("fb-chat-message-emoji");
});
it("renders a reopened cached thread and Read before any asynchronous refresh settles", () => {
  sentText(); m.messages = m.messages.map(message => ({ ...message as object, readByPeer: true }));
  m.cached = { messages: m.messages, outbox: [], media: [] };
  m.threadRead.mockReturnValue(new Promise(() => {}));
  render(thread());
  expect(screen.getByText("Already read")).toBeTruthy();
  expect(screen.getByRole("img", { name: "Read" })).toBeTruthy();
  expect(screen.queryByText("Opening messages…")).toBeNull();
});
it("reopens durable Read offline without receipt lookups for confirmed messages", async () => {
  sentText(); m.messages = m.messages.map(message => ({ ...message as object, readByPeer: true }));
  const rendered = await open();
  expect(screen.getByRole("img", { name: "Read" })).toBeTruthy();
  m.chat.status = "offline"; m.chat.currentProjections = null as never; rendered.rerender(thread());
  expect(screen.getByRole("img", { name: "Read" })).toBeTruthy();
  m.chat.status = "ready"; m.chat.currentProjections = { chat: { ...m.view } }; m.chat.revision++;
  rendered.rerender(thread());
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  expect(m.receipt).not.toHaveBeenCalled();
});
it("keeps known Read through transcript refresh, projection copies and a failed receipt lookup", async () => {
  sentText(); m.receipt.mockResolvedValue({ context: "authority", readIds: ["sent"] });
  const rendered = await open(); await screen.findByRole("img", { name: "Read" });
  m.receipt.mockRejectedValue(new Error("temporary network failure"));
  m.chat.currentProjections = { chat: { ...m.view } }; m.chat.revision++;
  rendered.rerender(thread());
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  expect(screen.getByRole("img", { name: "Read" })).toBeTruthy(); expect(screen.queryByRole("img", { name: "Sent" })).toBeNull();
  m.messages = [...m.messages]; m.chat.revision++; rendered.rerender(thread());
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  expect(m.receipt).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("img", { name: "Read" })).toBeTruthy();
});
it("keeps Read across mute-only member revisions without rechecking it", async () => {
  sentText(); m.receipt.mockResolvedValue({ context: "authority", readIds: ["sent"] });
  const rendered = await open(); await screen.findByRole("img", { name: "Read" });
  m.chat.currentProjections = { chat: { ...m.view, ownMuted: true, revision: 2 } };
  rendered.rerender(thread());
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  expect(m.receipt).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("img", { name: "Read" })).toBeTruthy();
});
it.each([null, "new-consent"])("keeps historical Read when a new message gets receipt context %s", async context => {
  sentText(); m.receipt.mockResolvedValue({ context: "authority", readIds: ["sent"] });
  const rendered = await open(); await screen.findByRole("img", { name: "Read" });
  m.receipt.mockResolvedValue({ context, readIds: [] });
  m.messages = [...m.messages, { id: "new", conversationId: "chat", authorId: "account", recipientId: "peer", body: "New message", messageType: "TEXT", server: { sequence: 2 } }];
  m.chat.revision++; rendered.rerender(thread());
  await screen.findByText("New message");
  await waitFor(() => expect(m.receipt).toHaveBeenCalledTimes(2));
  expect(m.receipt.mock.calls[1]?.[2]).toEqual(["new"]);
  expect(screen.getByRole("img", { name: "Read" })).toBeTruthy();
  expect(screen.getByRole("img", { name: "Sent" })).toBeTruthy();
});
it("retains historical Read across relationship changes without using it as receipt permission", async () => {
  sentText(); m.receipt.mockResolvedValue({ context: "authority", readIds: ["sent"] });
  const rendered = await open(); await screen.findByRole("img", { name: "Read" });
  m.receipt.mockImplementation(() => new Promise(() => {}));
  m.chat.currentProjections = { chat: { ...m.view, epoch: "relationship-b", revision: 2 } };
  rendered.rerender(thread());
  expect(screen.getByRole("img", { name: "Read" })).toBeTruthy();
  expect(m.observe).not.toHaveBeenCalled();
});
it("keeps historical Read while offline", async () => {
  sentText(); m.receipt.mockResolvedValue({ context: "authority", readIds: ["sent"] });
  const rendered = await open(); await screen.findByRole("img", { name: "Read" });
  m.chat.status = "offline"; rendered.rerender(thread());
  expect(screen.getByRole("img", { name: "Read" })).toBeTruthy(); expect(screen.queryByRole("img", { name: "Sent" })).toBeNull();
  m.chat.status = "ready";
  m.receipt.mockResolvedValue({ context: "authority", readIds: [] });
  rendered.rerender(thread()); await screen.findByRole("img", { name: "Read" });
});

it("attaches a report-origin subject to the first text only", async () => {
  const report = "00000000-0000-4000-8000-000000000007";
  render(thread(`?report=${report}`)); await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
  const field = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(field, { target: { value: "About this report" } }); fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledExactlyOnceWith("account", "chat", "peer", "About this report", report, undefined, expect.any(String), expect.any(Function)));
  await waitFor(() => expect(field).toHaveProperty("value", ""));
  await waitFor(() => expect(screen.getByTestId("query").textContent).toBe(""));
  fireEvent.change(field, { target: { value: "Now ordinary text" } }); fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenLastCalledWith("account", "chat", "peer", "Now ordinary text", undefined, undefined, expect.any(String), expect.any(Function)));
});

function geolocation() {
  let success: PositionCallback = () => {}, failure: PositionErrorCallback = () => {};
  const request = vi.fn((yes: PositionCallback, no: PositionErrorCallback) => { success = yes; failure = no; });
  vi.stubGlobal("navigator", new Proxy(navigator, { get: (target, key) => key === "geolocation"
    ? { getCurrentPosition: request } : Reflect.get(target, key, target) }));
  return { request, resolve: (accuracy = 25) => success({ coords: { latitude: 23, longitude: 90, accuracy } } as GeolocationPosition),
    reject: () => failure({ code: 1 } as GeolocationPositionError) };
}
async function locationPicker() {
  fireEvent.click(screen.getByRole("button", { name: "Conversation options" }));
  fireEvent.click(await screen.findByRole("button", { name: "Share location" }));
  return await screen.findByRole("dialog", { name: "Share a location" });
}
/** The form's one location row opens the sheet; search/GPS/exact live there. */
async function mapSheet(picker: HTMLElement) {
  fireEvent.click(within(picker).getByRole("button", { name: /choose on map/i }));
  return await screen.findByRole("dialog", { name: "Choose location" });
}
it("reviews an approximate or exact pin and sends only on a separate activation, keeping the draft", async () => {
  const geo = geolocation(); await open();
  const field = screen.getByRole("textbox", { name: "Message" }); fireEvent.change(field, { target: { value: "Keep draft" } });
  const picker = await locationPicker(); expect(geo.request).not.toHaveBeenCalled();
  expect(within(picker).getByRole("button", { name: "Send location" })).toHaveProperty("disabled", true);
  const sheet = await mapSheet(picker);
  fireEvent.click(within(sheet).getByRole("button", { name: "Use my location once" }));
  await waitFor(() => expect(geo.request).toHaveBeenCalledTimes(1));
  await act(async () => geo.resolve());
  expect(m.location).not.toHaveBeenCalled();
  fireEvent.click(within(sheet).getByRole("button", { name: "Use exact pin" }));
  expect(within(sheet).getByText(/shared in this chat/)).toBeTruthy();
  fireEvent.click(within(sheet).getByRole("button", { name: "Confirm location" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Choose location" })).toBeNull());
  expect(within(picker).getByText(/shared in this chat/)).toBeTruthy();
  fireEvent.click(within(picker).getByRole("button", { name: "Send location" }));
  await waitFor(() => expect(m.location).toHaveBeenCalledExactlyOnceWith("account", "chat", "peer", { lat: 23, lng: 90, accuracy: 25 }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(field).toHaveProperty("value", "Keep draft"); expect(m.text).not.toHaveBeenCalled();
  expect(screen.queryAllByText("Location shared.")).toHaveLength(0);
});
it.each([0, -1, Number.NaN])("does not invent an accuracy estimate for location %s", async (accuracy) => {
  const geo = geolocation(); await open(); const picker = await locationPicker();
  const sheet = await mapSheet(picker);
  fireEvent.click(within(sheet).getByRole("button", { name: "Use my location once" }));
  await waitFor(() => expect(geo.request).toHaveBeenCalledTimes(1));
  await act(async () => geo.resolve(accuracy)); expect(m.location).not.toHaveBeenCalled();
  // A conversation pin needs a usable estimate: the fix is refused, never
  // previewed with a made-up accuracy.
  expect(within(sheet).getByRole("alert").textContent).toMatch(/Location is unavailable/);
  expect(within(sheet).getByRole("button", { name: "Confirm location" })).toHaveProperty("disabled", true);
  expect(within(picker).getByRole("button", { name: "Send location" })).toHaveProperty("disabled", true);
});
it.each(["account", "relationship", "blocked"])("drops a delayed location result after %s changes", async (change) => {
  const geo = geolocation(); const rendered = await open();
  const picker = await locationPicker(); const sheet = await mapSheet(picker);
  fireEvent.click(within(sheet).getByRole("button", { name: "Use my location once" }));
  await waitFor(() => expect(geo.request).toHaveBeenCalledTimes(1));
  if (change === "account") m.chat.accountId = "another";
  else if (change === "relationship") m.view.mode = "REQUEST";
  else m.view.ownBlocked = true;
  rendered.rerender(thread()); await act(async () => geo.resolve()); expect(m.location).not.toHaveBeenCalled();
});
it("shows a location permission failure without sending or losing the draft", async () => {
  const geo = geolocation(); await open(); const picker = await locationPicker();
  const sheet = await mapSheet(picker);
  fireEvent.click(within(sheet).getByRole("button", { name: "Use my location once" }));
  await waitFor(() => expect(geo.request).toHaveBeenCalledTimes(1));
  await act(async () => geo.reject()); expect(m.location).not.toHaveBeenCalled();
  expect(within(sheet).getByRole("alert").textContent).toMatch(/Location permission/);
});
it("shares a manual approximate pin without a permission request or invented accuracy", async () => {
  const geo = geolocation(); await open(); const picker = await locationPicker();
  fireEvent.click(within(picker).getByRole("button", { name: "Enter location" }));
  fireEvent.change(within(picker).getByRole("combobox", { name: "Approximate location" }), { target: { value: "23.810332, 90.412518" } });
  expect(within(picker).getByText("23.810, 90.413")).toBeTruthy();
  fireEvent.click(within(picker).getByRole("button", { name: "Send location" }));
  await waitFor(() => expect(m.location).toHaveBeenCalledExactlyOnceWith("account", "chat", "peer", { lat: 23.81, lng: 90.413, accuracy: null }));
  expect(geo.request).not.toHaveBeenCalled();
});
it("wires place suggestions to explicit submit only, never to typing", async () => {
  await open(); const picker = await locationPicker();
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn((input: unknown) => {
    requests.push(String(input));
    return Promise.reject(new Error("no network in this test"));
  }));
  fireEvent.click(within(picker).getByRole("button", { name: "Enter location" }));
  const field = within(picker).getByRole("combobox", { name: "Approximate location" });
  expect(field.getAttribute("aria-autocomplete")).toBe("list");
  expect(field.getAttribute("aria-expanded")).toBe("false");
  expect(within(picker).getByRole("button", { name: "Search places" })).toHaveProperty("disabled", true);

  fireEvent.change(field, { target: { value: "Dhanmondi Lake" } });
  expect(requests).toHaveLength(0);
  expect(within(picker).queryByRole("listbox")).toBeNull();
});
it("cancels the location picker without sending and rejects duplicate send activation", async () => {
  await open(); let picker = await locationPicker();
  fireEvent.click(within(picker).getByRole("button", { name: "Enter location" }));
  fireEvent.change(within(picker).getByRole("combobox", { name: "Approximate location" }), { target: { value: "23, 90" } });
  fireEvent.click(within(picker).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull()); expect(m.location).not.toHaveBeenCalled();
  picker = await locationPicker();
  expect(within(picker).getByRole("button", { name: "Send location" })).toHaveProperty("disabled", true);
  fireEvent.click(within(picker).getByRole("button", { name: "Enter location" }));
  fireEvent.change(within(picker).getByRole("combobox", { name: "Approximate location" }), { target: { value: "23, 90" } });
  let done!: () => void; m.location.mockReturnValue(new Promise<void>(resolve => { done = resolve; }));
  const send = within(picker).getByRole("button", { name: "Send location" }); fireEvent.click(send); fireEvent.click(send);
  expect(m.location).toHaveBeenCalledTimes(1); await act(async () => done());
});
it("sets mute explicitly without replacing the draft or optimistically claiming a saved preference", async () => {
  let finish:()=>void=()=>{};m.mute.mockImplementation(()=>new Promise<void>(resolve=>{finish=resolve;}));
  const rendered=await open();fireEvent.change(screen.getByRole("textbox",{name:"Message"}),{target:{value:"Keep this draft"}});
  fireEvent.click(screen.getByRole("button",{name:"Conversation options"}));
  const control=screen.getByRole("switch",{name:"Mute notifications"});
  expect(control.getAttribute("aria-checked")).toBe("false");fireEvent.click(control);
  expect(m.mute).toHaveBeenCalledExactlyOnceWith("account","chat",true);
  expect(control).toHaveProperty("disabled",true);expect(control.getAttribute("aria-checked")).toBe("false");
  await act(async()=>{m.view.ownMuted=true;finish();});rendered.rerender(thread());
  await waitFor(()=>expect(control.getAttribute("aria-checked")).toBe("true"));
  fireEvent.keyDown(document,{key:"Escape"});await waitFor(()=>expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("textbox",{name:"Message"})).toHaveProperty("value","Keep this draft");
  expect(screen.getByLabelText("Notifications muted")).toBeTruthy();
});
it("keeps the conversation info live while a mute change is in flight", async () => {
  let finish:()=>void=()=>{};m.mute.mockImplementation(()=>new Promise<void>(resolve=>{finish=resolve;}));
  await open();fireEvent.click(screen.getByRole("button",{name:"Conversation options"}));
  const dialog=screen.getByRole("dialog",{name:"Conversation info"});
  const control=within(dialog).getByRole("switch",{name:"Mute notifications"});
  fireEvent.click(control);
  // Only the switch that was pressed waits for the server; the rest of the
  // pane keeps painting and stays interactive, and the old placeholder
  // sentence never replaces the row.
  expect(control).toHaveProperty("disabled",true);
  expect(within(dialog).getByRole("button",{name:"Search chat"})).toHaveProperty("disabled",false);
  expect(within(dialog).queryByText(/can change once this chat loads/i)).toBeNull();
  await act(async()=>{finish();});
});
it("keeps mute failure in conversation info without showing a saved state",async()=>{
  m.mute.mockRejectedValue(new Error("refused"));await open();fireEvent.click(screen.getByRole("button",{name:"Conversation options"}));
  const dialog=screen.getByRole("dialog",{name:"Conversation info"});fireEvent.click(within(dialog).getByRole("switch",{name:"Mute notifications"}));
  await waitFor(()=>expect(within(dialog).getByRole("alert").textContent).toMatch(/notifications.*could not be saved/i));
  expect(within(dialog).getByRole("switch").getAttribute("aria-checked")).toBe("false");
});
it("keeps a cached mute indication but disables changes while offline",async()=>{
  m.view.ownMuted=true;m.chat.status="offline";await open();fireEvent.click(screen.getByRole("button",{name:"Conversation options"}));
  const control=screen.getByRole("switch",{name:"Mute notifications"});expect(control.getAttribute("aria-checked")).toBe("true");expect(control).toHaveProperty("disabled",true);
  fireEvent.click(control);expect(m.mute).not.toHaveBeenCalled();
});
it("searches saved text without exposing unsent bodies and returns focus to the actual message", async () => {
  m.messages = [
    { ...received("TEXT"), id:"first", body:"The blue wallet is safe" },
    { ...received("TEXT"), id:"removed", body:"Secret blue wallet", unsentAt:1 },
    { ...received("TEXT"), id:"other", body:"Meet at the station" },
  ];
  await open();fireEvent.click(screen.getByRole("button", { name:"Conversation options" }));
  fireEvent.click(screen.getByRole("button", { name:"Search chat" }));
  const dialog=screen.getByRole("dialog", {name:"Search chat"});
  // The in-chat sheet renders the one shared search field, not a second style.
  expect(dialog.querySelector("[data-search-field]")).toBeTruthy();
  fireEvent.change(within(dialog).getByRole("searchbox", {name:"Search messages"}), {target:{value:"BLUE WALLET"}});
  expect(within(dialog).getByRole("status").textContent).toBe("1 message found");
  expect(within(dialog).queryByText("Secret blue wallet")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", {name:/The blue wallet is safe/}));
  await waitFor(()=>expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement?.textContent).toContain("The blue wallet is safe");
  expect(document.activeElement?.closest('ol[aria-label="Messages"]')).toBeTruthy();
});
it.each([['CONNECTED','Archive','hide'],['REQUEST','Hide request','hide']])("uses existing visibility semantics from %s conversation info", async (mode,label,action) => {
  m.view.mode=mode;await open();fireEvent.click(screen.getByRole("button", { name:"Conversation options" }));
  const dialog=screen.getByRole("dialog",{name:"Conversation info"});
  fireEvent.click(within(dialog).getByRole("button",{name:label}));
  await waitFor(()=>expect(m.relationship).toHaveBeenCalledExactlyOnceWith("account","chat",action));
  await waitFor(()=>expect(screen.queryByRole("dialog")).toBeNull());
});
it("keeps failed destructive operations in a labelled confirmation with their error", async () => {
  m.messages=[received("TEXT")];m.remove.mockRejectedValue(new Error("refused"));await open();
  fireEvent.click(screen.getByRole("button",{name:"Options for received message"}));
  fireEvent.click(screen.getByRole("menuitem",{name:"Delete for me"}));
  const dialog=screen.getByRole("alertdialog",{name:"Delete for me?"});
  fireEvent.click(within(dialog).getByRole("button",{name:"Delete for me"}));
  await waitFor(()=>expect(within(dialog).getByRole("alert").textContent).toMatch(/Could not confirm/));
  expect(screen.getByText("Caption")).toBeTruthy();
});
it("shows shared pins under the header and rings the message it jumps to", async () => {
  m.messages = [
    { ...received("TEXT"), id: "pinned", body: "Bring the charger" },
    { ...received("TEXT"), id: "later", body: "See you", server: { eventId: "event-2", sequence: 2 } },
  ];
  m.view.pinnedMessageIds = ["pinned"];
  await open();
  const strip = screen.getByRole("region", { name: "Pinned messages" });
  fireEvent.click(within(strip).getByRole("button", { name: /Pinned message from/ }));
  const row = document.querySelector<HTMLElement>('[data-chat-message="pinned"]');
  await waitFor(() => expect(row?.querySelector(".fb-chat-message")?.className).toMatch(/fb-chat-flash-[ab]/));
  expect(document.activeElement).toBe(row);
});
it("pins and unpins from the existing message menu and stops at three", async () => {
  m.messages = [
    { ...received("TEXT"), id: "one" }, { ...received("TEXT"), id: "two" },
    { ...received("TEXT"), id: "three" }, { ...received("TEXT"), id: "four", server: { eventId: "event-4", sequence: 4 } },
  ];
  m.view.pinnedMessageIds = ["one", "two", "three"];
  await open();
  fireEvent.click(screen.getAllByRole("button", { name: "Options for received message" })[0]!);
  fireEvent.click(screen.getByRole("menuitem", { name: "Unpin" }));
  await waitFor(() => expect(m.pin).toHaveBeenCalledWith("account", "chat", "one", false));
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getAllByRole("button", { name: "Options for received message" })[3]!);
  expect(screen.getByRole("menuitem", { name: "Pin" }).getAttribute("aria-disabled")).toBe("true");
});
it("drops a pin whose message is unsent or no longer on this device", async () => {
  m.messages = [{ ...received("TEXT"), id: "gone", unsentAt: 1 }];
  m.view.pinnedMessageIds = ["gone", "missing"];
  await open();
  expect(screen.queryByRole("region", { name: "Pinned messages" })).toBeNull();
});
it("reports the participant directly instead of reusing a previously selected message", async () => {
  m.messages=[received("TEXT")];await open();
  fireEvent.click(screen.getByRole("button",{name:"Options for received message"}));
  fireEvent.keyDown(document,{key:"Escape"});await waitFor(()=>expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByRole("button",{name:"Conversation options"}));
  fireEvent.click(screen.getByRole("button",{name:"Report account"}));
  const dialog=screen.getByRole("dialog",{name:"Report a problem"});
  expect(within(dialog).getByText("Tell us what is wrong with this person.")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("radio",{name:/harassment/i}));
  fireEvent.click(within(dialog).getByRole("button",{name:/send report/i}));
  await waitFor(()=>expect(m.report).toHaveBeenCalledWith(expect.objectContaining({
    targetType: "USER", targetId: "peer", conversationId: "chat",
    evidence: [{ id: "message", body: "Caption" }],
  }), expect.anything()));
});
it("reports the held copy of an unsent message, then stops offering it", async () => {
  const held = "00000000-0000-4000-8000-0000000000aa";
  m.messages = [{ ...received("TEXT"), id: held, body: "", unsentAt: 5 }];
  m.holdIds.mockImplementation(async () => [held]);
  m.hold.mockImplementation(async () => ({ messageId: held, conversationId: "chat", authorId: "peer",
    recipientId: "account", body: "the removed words", heldAt: 5, expiresAt: Date.now() + 60_000 }));
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Options for received message" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Report message" }));
  const dialog = await screen.findByRole("dialog", { name: "Report a problem" });
  fireEvent.click(within(dialog).getByRole("radio", { name: /harassment/i }));
  fireEvent.click(within(dialog).getByRole("button", { name: /send report/i }));
  await waitFor(() => expect(m.report).toHaveBeenCalledWith(expect.objectContaining({
    targetType: "MESSAGE", targetId: held, accountId: "account", body: "the removed words",
  }), expect.anything()));
  await waitFor(() => expect(m.purgeHold).toHaveBeenCalledWith("account", held));
});
it("does not offer a report for an unsent message whose hidden copy has expired", async () => {
  m.messages = [{ ...received("TEXT"), id: "00000000-0000-4000-8000-0000000000ab", body: "", unsentAt: 5 }];
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Options for received message" }));
  expect(screen.queryByRole("menuitem", { name: "Report message" })).toBeNull();
});
it("sends desktop Enter once but preserves Shift+Enter and IME composition", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("pointer: fine"), addEventListener() {}, removeEventListener() {} }));
  await open();const field=screen.getByRole("textbox",{name:"Message"});
  fireEvent.change(field,{target:{value:"Hello"}});
  fireEvent.keyDown(field,{key:"Enter",shiftKey:true});expect(m.text).not.toHaveBeenCalled();
  fireEvent.compositionStart(field);fireEvent.keyDown(field,{key:"Enter"});expect(m.text).not.toHaveBeenCalled();
  fireEvent.compositionEnd(field);fireEvent.keyDown(field,{key:"Enter"});
  await waitFor(()=>expect(m.text).toHaveBeenCalledExactlyOnceWith("account","chat","peer","Hello",undefined,undefined,expect.any(String),expect.any(Function)));
  await waitFor(()=>expect(field).toHaveProperty("value",""));
});
it("offers an accessible photo picker in a connected conversation", async () => {
  await open();
  const strip = openAttachments();
  expect((within(strip).getByRole("button", { name: "Photos and videos" }) as HTMLButtonElement).disabled).toBe(false);
  expect((within(strip).getByRole("button", { name: "Camera" }) as HTMLButtonElement).disabled).toBe(false);
});
it("does not offer an active photo picker in a request", async () => {
  m.view.mode = "REQUEST"; await open();
  const strip = openAttachments();
  expect((within(strip).getByRole("button", { name: "Photos and videos" }) as HTMLButtonElement).disabled).toBe(true);
  expect((within(strip).getByRole("button", { name: "Camera" }) as HTMLButtonElement).disabled).toBe(true);
});
it("prepares a selected web photo and allows removing the draft", async () => {
  m.prepare.mockResolvedValue({ bytes: new Uint8Array([1]).buffer, sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 1, height: 1 });
  await open();
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["x"], "p.jpg", { type: "image/jpeg" })] } });
  await waitFor(() => expect(screen.getByRole("button", { name: /remove photo/i })).toBeTruthy());
  expect(m.prepare).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: /remove photo/i }));
  expect(screen.queryByRole("button", { name: /remove photo/i })).toBeNull();
});
it("gives a pasted image the same reviewed tile as one picked from the file input", async () => {
  m.prepare.mockResolvedValue({ bytes: new Uint8Array([1]).buffer, sha256: "a".repeat(64), mime: "image/png", byteSize: 1, width: 2, height: 2 });
  await open();
  // Paste first: an image-only clipboard arrival must reach the one staging
  // lane, not a second loop of its own.
  fireEvent.paste(screen.getByRole("textbox", { name: "Message" }), {
    clipboardData: { getData: () => "", files: [new File([new Uint8Array([1])], "paste.png", { type: "image/png" })] },
  });
  await screen.findByRole("button", { name: /^Review photo 1 of 1$/ });
  const pasted = document.querySelector<HTMLElement>(".fb-chat-photo-draft .fb-chat-photo-open")!;
  expect(pasted.querySelector("img")).toBeTruthy();
  // Attachments live inside the composer surface, Messenger-style, not in a
  // separate strip floating above it.
  expect(pasted.closest(".fb-peer-composer")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /remove photo 1/i }));

  // Pick next: the same tile from the same lane.
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["x"], "pick.png", { type: "image/png" })] } });
  await screen.findByRole("button", { name: /^Review photo 1 of 1$/ });
  const picked = document.querySelector<HTMLElement>(".fb-chat-photo-draft .fb-chat-photo-open")!;
  expect(picked.querySelector("img")).toBeTruthy();
  expect(m.prepare).toHaveBeenCalledTimes(2);
});
it("keeps the same photo and caption on retry after uncertain admission", async () => {
  m.prepare.mockResolvedValue({ bytes: new Uint8Array([1]).buffer, sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 1, height: 1 });
  m.send.mockRejectedValueOnce(new Error("uncertain")).mockResolvedValueOnce("saved");
  await open();
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["x"], "p.jpg", { type: "image/jpeg" })] } });
  await waitFor(() => expect(screen.getByText("1 photo ready. Tap one to review.")).toBeTruthy());
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "caption" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.send).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.send).toHaveBeenCalledTimes(2));
  expect(m.send.mock.calls[1]).toEqual(m.send.mock.calls[0]);
});

/** Stage one prepared still and wait for its review frame. */
async function stagePhoto(name = "p.jpg") {
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["x"], name, { type: "image/jpeg" })] } });
  await screen.findByRole("button", { name: /^Review photo 1 of 1$/ });
}
/** A rendered YouTube link asks oEmbed for a title; a test never does. */
function stubPreviewFetch() {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({}) }));
}

it("sends a bare YouTube link after a photo instead of as its caption", async () => {
  const link = "https://youtu.be/dQw4w9WgXcQ";
  stubPreviewFetch();
  m.prepare.mockResolvedValue({ bytes: new Uint8Array([1]).buffer, sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  await open();
  await stagePhoto();
  const field = screen.getByLabelText("Message");
  fireEvent.change(field, { target: { value: link } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.send).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  // The photo bubble never carries the link as its caption.
  expect(m.send.mock.calls[0]?.[3]).toBe("");
  expect(m.text.mock.calls[0]?.[3]).toBe(link);
  // The link is a separate message after the media, with its own fresh instant.
  expect(m.send.mock.invocationCallOrder[0]).toBeLessThan(m.text.mock.invocationCallOrder[0]!);
  expect(typeof m.text.mock.calls[0]?.[8]).toBe("number");
  await waitFor(() => expect(field).toHaveProperty("value", ""));
});

it("sends a document without a bare YouTube caption and posts the link separately", async () => {
  const link = "https://youtu.be/dQw4w9WgXcQ";
  stubPreviewFetch();
  m.upload.mockResolvedValue({ key: "files/account/chat/notes.pdf", name: "notes.pdf", mime: "application/pdf", byteSize: 3, kind: "pdf" });
  await open();
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: link } });
  fireEvent.change(screen.getByLabelText("Choose documents or audio"), { target: { files: [new File(["pdf"], "notes.pdf", { type: "application/pdf" })] } });
  // The document joins the composer tray first; the link splits only when the
  // reader deliberately sends the batch.
  await screen.findByText("1 attachment ready. Tap Send to share.");
  expect(m.text).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  const fileBody = String(m.text.mock.calls[0]?.[3]);
  // The file message is the marker only; the link is the next message.
  expect(fileBody.startsWith("norfold-file:v1:")).toBe(true);
  expect(fileBody).not.toContain(link);
  expect(m.text.mock.calls[1]?.[3]).toBe(link);
  await waitFor(() => expect(screen.getByLabelText("Message")).toHaveProperty("value", ""));
});

it("keeps a prose caption on the photo and sends no separate text", async () => {
  const caption = "look at this https://youtu.be/dQw4w9WgXcQ";
  stubPreviewFetch();
  m.prepare.mockResolvedValue({ bytes: new Uint8Array([1]).buffer, sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  await open();
  await stagePhoto();
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: caption } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.send).toHaveBeenCalledTimes(1));
  expect(m.send.mock.calls[0]?.[3]).toBe(caption);
  expect(m.text).not.toHaveBeenCalled();
});

it("keeps the draft and the link identity when only the split link fails", async () => {
  const link = "https://youtu.be/dQw4w9WgXcQ";
  stubPreviewFetch();
  m.prepare.mockResolvedValue({ bytes: new Uint8Array([1]).buffer, sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  m.text.mockRejectedValueOnce(new Error("link refused"));
  await open();
  await stagePhoto();
  const field = screen.getByLabelText("Message");
  fireEvent.change(field, { target: { value: link } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.send).toHaveBeenCalledTimes(1));
  expect(await screen.findByText("Your attachments were sent, but the link was not. Tap Send to try again.")).toBeTruthy();
  // The media success is kept; the draft keeps the exact link for the retry.
  expect(screen.queryByRole("button", { name: /remove photo/i })).toBeNull();
  expect(field).toHaveProperty("value", link);
  expect(m.text).toHaveBeenCalledTimes(1);
  const firstId = m.text.mock.calls[0]?.[6];
  expect(typeof firstId).toBe("string");
  // With the tray empty, the retry is the ordinary text send of the same draft
  // revision and must reuse the failed link admission's identity.
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  expect(m.text.mock.calls[1]?.[6]).toBe(firstId);
  await waitFor(() => expect(field).toHaveProperty("value", ""));
});

it("sends two photos captionless and one link message after both", async () => {
  const link = "https://youtu.be/dQw4w9WgXcQ";
  stubPreviewFetch();
  m.prepare.mockResolvedValue({ bytes: new Uint8Array([1]).buffer, sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  await open();
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [
    new File(["a"], "a.jpg", { type: "image/jpeg" }),
    new File(["b"], "b.jpg", { type: "image/jpeg" }),
  ] } });
  await screen.findByRole("button", { name: /^Review photo 2 of 2$/ });
  const field = screen.getByLabelText("Message");
  fireEvent.change(field, { target: { value: link } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.send).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  expect(m.send.mock.calls.map((call) => call[3])).toEqual(["", ""]);
  expect(m.text.mock.calls[0]?.[3]).toBe(link);
  expect(Math.max(...m.send.mock.invocationCallOrder)).toBeLessThan(m.text.mock.invocationCallOrder[0]!);
  await waitFor(() => expect(field).toHaveProperty("value", ""));
});

it("sends a staged video without a bare link caption and posts the link separately", async () => {
  const link = "https://youtu.be/dQw4w9WgXcQ";
  stubPreviewFetch();
  m.upload.mockResolvedValue({ key: "files/account/chat/clip.mp4", name: "clip.mp4", mime: "video/mp4", byteSize: 12, kind: "video" });
  await open();
  fireEvent.change(screen.getByLabelText("Choose photos or videos"), { target: { files: [new File(["video"], "clip.mp4", { type: "video/mp4" })] } });
  await screen.findByText("1 attachment ready. Tap Send to share.");
  const field = screen.getByLabelText("Message");
  fireEvent.change(field, { target: { value: link } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  // The staged video is the file lane inside the media send: marker only, then
  // the link as its own message.
  expect(m.upload).toHaveBeenCalledTimes(1);
  const fileBody = String(m.text.mock.calls[0]?.[3]);
  expect(fileBody.startsWith("norfold-file:v1:")).toBe(true);
  expect(fileBody).not.toContain(link);
  expect(m.text.mock.calls[1]?.[3]).toBe(link);
  expect(m.text.mock.invocationCallOrder[0]).toBeLessThan(m.text.mock.invocationCallOrder[1]!);
  await waitFor(() => expect(field).toHaveProperty("value", ""));
});

it("shows an image-only message as waiting for its attachment, not as a stalled read", async () => {
  m.messages = [{ id: "message", conversationId: "chat", authorId: "peer", recipientId: "account", body: "", messageType: "MEDIA", server: { eventId: "event", sequence: 1 } }];
  await open();
  // The row has no attachment record yet. That is "not received", which is not
  // the same fact as ChatPhoto's in-flight byte read, so the two must not share
  // one sentence.
  expect(screen.getByText("Photo not received yet")).toBeTruthy();
  expect(screen.queryByText("Photo loading…")).toBeNull();
});

/** Capture every observer the transcript gate creates, so its options can be read. */
function stubTranscriptObserver() {
  const created: Array<{ callback: IntersectionObserverCallback; options: IntersectionObserverInit | undefined }> = [];
  class FakeIntersectionObserver {
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds: number[] = [];
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      created.push({ callback, options });
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): IntersectionObserverEntry[] { return []; }
  }
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  return created;
}

it("ties the photo read to the transcript scroller, not the window", async () => {
  const created = stubTranscriptObserver();
  // Keep the row far outside the scroller's band so the bounded deadline
  // defers it (1200 + 3x6000 = 19.2s) and only the observer report can open the
  // gate here.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const box = { x: 0, y: 0, top: 0, left: 0, bottom: 200, right: 200, width: 200, height: 200, toJSON: () => ({}) };
    return (this.classList.contains("fb-chat-photo") ? { ...box, top: 5_000, bottom: 5_200 } : box) as DOMRect;
  });
  const run = photoRun(1);
  m.messages = run.messages; m.media = run.media;
  m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  await open();
  const scroller = document.querySelector(".fb-chat-messages");
  expect(scroller).toBeTruthy();
  // Rows live inside an overflow:auto scroller, so a viewport-root margin is
  // clipped to a zero-area rect and never reaches them. The root must be the
  // scroller itself, with the declared pre-load band.
  const gate = created.find((entry) => entry.options?.root === scroller);
  expect(gate).toBeTruthy();
  expect(gate?.options?.rootMargin).toBe("600px 0px");
  // No gate may fall back to the viewport: an observer carrying this margin but
  // no root is the original defect, and it can never report these rows.
  expect(created.filter((entry) => entry.options?.rootMargin === "600px 0px"
    && (entry.options?.root === undefined || entry.options?.root === null))).toHaveLength(0);
  // Not requested yet: no read, and the frame says nothing to the eye.
  expect(m.read).not.toHaveBeenCalled();
  expect(document.querySelector(".fb-chat-photo")?.getAttribute("data-photo-state")).toBe("idle");

  await act(async () => {
    gate?.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
  });
  await waitFor(() => expect(m.read).toHaveBeenCalledWith("account", "media-1"));
  await waitFor(() => expect(document.querySelector(".fb-chat-photo img")).toBeTruthy());
});

it("reads a row the scroller never reports, on the bounded deadline", async () => {
  stubTranscriptObserver();
  const run = photoRun(1);
  m.messages = run.messages; m.media = run.media;
  m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  await open();
  // The stub never intersects. A row must not sit at "loading" forever, so the
  // fallback reads it after the bounded deadline instead of waiting for a
  // report that never comes.
  await waitFor(() => expect(m.read).toHaveBeenCalledWith("account", "media-1"), { timeout: 3_000 });
});

it("offers one repair press on a photo whose read failed", async () => {
  const run = photoRun(1);
  m.messages = run.messages; m.media = run.media;
  m.read.mockRejectedValueOnce(new Error("store refused")).mockResolvedValueOnce(new Uint8Array([1]).buffer);
  await open();
  expect(await screen.findByText("Could not load photo.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(m.read).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(document.querySelector(".fb-chat-photo img")).toBeTruthy());
});

it("caps stored-byte reads at four across the whole transcript", async () => {
  const resolvers: Array<(value: ArrayBuffer | null) => void> = [];
  m.read.mockImplementation(() => new Promise<ArrayBuffer | null>((resolve) => { resolvers.push(resolve); }));
  // Six separate sends, each outside the rolling media-run window, so all six
  // rows read on their own instead of collapsing into a four-cell album.
  const base = new Date(2026, 0, 15, 12, 0, 0).getTime();
  m.messages = Array.from({ length: 6 }, (_, index) => ({
    id: `shot-${index}`, conversationId: "chat", authorId: "account", recipientId: "peer",
    body: "", messageType: "MEDIA", createdAt: base + index * 120_000,
    server: { eventId: `event-${index}`, sequence: index + 1 },
  }));
  m.media = Array.from({ length: 6 }, (_, index) => ({
    id: `shot-media-${index}`, messageId: `shot-${index}`, direction: "OUT",
    state: "READY", width: 2, height: 1, mime: "image/jpeg",
  }));
  await open();
  expect(m.read).toHaveBeenCalledTimes(4);
  // Finishing one read frees exactly one slot; the next queued row starts.
  await act(async () => { resolvers.shift()?.(null); });
  await waitFor(() => expect(m.read).toHaveBeenCalledTimes(5));
  // Drain the rest so no read outlives the test.
  await act(async () => {
    for (let pass = 0; pass < 3; pass += 1) {
      resolvers.splice(0).forEach((resolve) => resolve(null));
      await Promise.resolve();
    }
  });
});

it("does not keep Sending on a stored row with no outbox entry and no server id", async () => {
  // A state-change write or a snapshot import can store a row without a server
  // id and without an outbox entry. There is nothing left that could finish
  // "Sending", so the row must not paint it.
  m.messages = [{ id: "stored-copy", conversationId: "chat", authorId: "account", recipientId: "peer",
    body: "Local copy", messageType: "TEXT", createdAt: Date.now() }];
  m.outbox = [];
  await open();
  expect(screen.queryByText("Sending…")).toBeNull();
  // A settled local copy says nothing: no saved sentence and no send mark.
  expect(screen.queryByText("Message saved")).toBeNull();
  expect(document.querySelector(".fb-chat-status-sending")).toBeNull();
});
it("does not claim a photo was sent while its attachment is uploading", async () => {
  m.messages = [{ id: "message", conversationId: "chat", authorId: "account", recipientId: "peer", body: "caption", messageType: "MEDIA", server: { eventId: "event", sequence: 1 } }];
  m.media = [{ id: "photo", messageId: "message", direction: "OUT", state: "UPLOADING", width: 2, height: 1, mime: "image/jpeg" }];
  await open();
  expect(screen.queryByRole("img", { name: "Sent" })).toBeNull();
  expect(document.querySelector(".fb-chat-status-sending .sr-only")?.textContent).toBe("Sending");
  expect(screen.queryByText("Sending…")).toBeNull();
});

it("shows and opens the correlated local photo with an accessible label", async () => {
  vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:photo"), revokeObjectURL: vi.fn() });
  m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  m.messages = [{ id: "message", conversationId: "chat", authorId: "peer", recipientId: "account", body: "caption", messageType: "MEDIA", server: { eventId: "event", sequence: 1 } }];
  m.media = [{ id: "photo", messageId: "message", direction: "IN", state: "READY", width: 2, height: 1, mime: "image/jpeg", expiresAt: Date.now() + 100000 }];
  await open();
  await waitFor(() => expect(screen.getByRole("button", { name: /view photo/i })).toBeTruthy());
  expect(m.read).toHaveBeenCalledWith("account", "photo");
  fireEvent.click(screen.getByRole("button", { name: /view photo/i }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Photo viewer" })).toBeTruthy());
  expect(screen.getByText("caption")).toBeTruthy();
});
it("offers Download again when a photo is evicted", async () => {
  m.messages = [{ id: "message", conversationId: "chat", authorId: "peer", recipientId: "account", body: "", messageType: "MEDIA", server: { eventId: "event", sequence: 1 } }];
  m.media = [{ id: "photo", messageId: "message", direction: "IN", state: "EVICTED", width: 2, height: 1, mime: "image/jpeg", expiresAt: Date.now() + 100000 }];
  await open();
  fireEvent.click(await screen.findByRole("button", { name: /download again/i }));
  await waitFor(() => expect(m.download).toHaveBeenCalledWith("account", "chat", "photo"));
});
it("leaves a locally pending photo alone because an in-flight send has no removal control", async () => {
  m.messages = [{ id: "message", conversationId: "chat", authorId: "account", recipientId: "peer", body: "", messageType: "MEDIA" }];
  m.media = [{ id: "photo", messageId: "message", direction: "OUT", state: "QUEUED", width: 2, height: 1, mime: "image/jpeg" }];
  await open();
  // Removal is a remedy for a failure, not a cancel for a send in flight: while
  // the photo is still pending the row shows no Remove control and no
  // confirmation path, and the send is never removed or unsent.
  expect(screen.queryByRole("button", { name: "Remove pending photo" })).toBeNull();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(m.remove).not.toHaveBeenCalled();
  expect(document.querySelector('[data-chat-message="message"]')).toBeTruthy();
});
function photoRun(count: number, start = 1_000) {
  const messages: Array<Record<string, unknown>> = Array.from({ length: count }, (_, index) => ({
    id: `photo-${index + 1}`, conversationId: "chat", authorId: "account", recipientId: "peer",
    body: index === 0 ? "Two shots" : "", messageType: "MEDIA",
    createdAt: start + index * 1_000, server: { eventId: `event-${index}`, sequence: index + 1 },
  }));
  const media: Array<Record<string, unknown>> = messages.map((message, index) => ({
    id: `media-${index + 1}`, messageId: message.id, direction: "OUT", state: "READY", width: 2, height: 1, mime: "image/jpeg" }));
  return { messages, media };
}
it("shows only live image attachments from photo or legacy messages in shared images", async () => {
  m.messages = [
    { id: "photo", messageType: "MEDIA" }, { id: "legacy" },
    { id: "voice", messageType: "VOICE" }, { id: "audio-media", messageType: "MEDIA" },
    { id: "text", messageType: "TEXT" }, { id: "unsent", messageType: "MEDIA", unsentAt: 1 },
  ];
  m.media = [
    ["photo", "image/jpeg"], ["legacy", "image/png"], ["voice", "audio/webm"],
    ["audio-media", "audio/webm"], ["text", "image/jpeg"], ["unsent", "image/jpeg"],
  ].map(([messageId, mime]) => ({ id: messageId, messageId, mime, width: 2, height: 1 }));
  m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  render(<MemoryRouter><ConversationInfo accountId="account" conversationId="chat" peer={{ id: "peer", username: "peer", name: "Peer" }} /></MemoryRouter>);
  const gallery = await screen.findByRole("region", { name: "Images" });
  await waitFor(() => expect(within(gallery).getByText("2")).toBeTruthy());
  await waitFor(() => expect(within(gallery).getAllByRole("button", { name: "View photo" })).toHaveLength(2));
  expect(m.read.mock.calls.map((call) => call[1]).sort()).toEqual(["legacy", "photo"]);
});
it("keeps nearby photos from one selection as separate rows with their own actions", async () => {
  const run = photoRun(3); run.messages[2]!.readByPeer = true;
  m.messages = run.messages; m.media = run.media; m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  await open();
  // Fewer than four items never collapse into an
  // album, so each photo keeps its own row, caption, receipt and menu.
  expect(screen.queryByRole("listitem", { name: /photos/i })).toBeNull();
  expect(document.querySelector(".fb-chat-run")).toBeNull();
  expect(document.querySelectorAll("li.fb-chat-line")).toHaveLength(3);
  expect(document.querySelectorAll("[data-chat-message]")).toHaveLength(3);
  expect(screen.getAllByText("Two shots")).toHaveLength(1);
  expect(screen.getByRole("img", { name: "Read" })).toBeTruthy();
  // Every member still owns its own menu target.
  expect(screen.getAllByRole("button", { name: "Options for your message" })).toHaveLength(3);
  expect(document.querySelector('[data-chat-message="photo-2"]')).toBeTruthy();
});
it("deletes only the selected sent photo inside a capped album", async () => {
  const run = photoRun(5);
  m.messages = run.messages; m.media = run.media; m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  await open();
  // Five items are a real capped album; the target stays a visible cell.
  expect(screen.getByRole("listitem", { name: "5 photos" })).toBeTruthy();
  const second = document.querySelector<HTMLElement>('[data-chat-message="photo-2"]')!;
  fireEvent.click(within(second).getByRole("button", { name: "Options for your message" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete for me" }));
  const dialog = screen.getByRole("alertdialog", { name: "Delete for me?" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete for me" }));
  await waitFor(() => expect(m.remove.mock.calls).toEqual([["account", "chat", "photo-2", false]]));
});
it("keeps each photo's own caption instead of promoting one inside an album", async () => {
  const run = photoRun(4);
  // Captions on two non-adjacent members, inside a four-item album.
  run.messages[0]!.body = "Two shots";
  run.messages[2]!.body = "And this";
  m.messages = run.messages; m.media = run.media; m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  await open();
  // Four items form the album, and a caption never
  // moves to a leader or to a neighbour - each stays inside its own cell.
  expect(screen.getByRole("listitem", { name: "4 photos" })).toBeTruthy();
  expect(document.querySelectorAll("[data-chat-message]")).toHaveLength(4);
  expect(document.querySelector('[data-chat-message="photo-1"]')?.textContent).toContain("Two shots");
  expect(document.querySelector('[data-chat-message="photo-1"]')?.textContent).not.toContain("And this");
  expect(document.querySelector('[data-chat-message="photo-3"]')?.textContent).toContain("And this");
});
it("does not preview a quoted photo while the conversation hides photos", async () => {
  m.view.mode = "REQUEST";
  m.messages = [
    { id: "quoted", conversationId: "chat", authorId: "account", recipientId: "peer", body: "", messageType: "MEDIA",
      createdAt: 1_000, server: { eventId: "event-q", sequence: 1 } },
    { id: "reply", conversationId: "chat", authorId: "peer", recipientId: "account", body: "Which one?", messageType: "TEXT",
      createdAt: 2_000, replyToId: "quoted", server: { eventId: "event-r", sequence: 2 } },
  ];
  m.media = [{ id: "media-q", messageId: "quoted", direction: "IN", state: "READY", width: 2, height: 1, mime: "image/jpeg" }];
  m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  await open();
  const quote = screen.getByRole("button", { name: /Quoted message/ });
  expect(quote.querySelector("img.fb-chat-quote-thumb")).toBeNull();
  expect(within(quote).getByText("Photo")).toBeTruthy();
});
it("caps a five-photo selection at four cells and counts the hidden one", async () => {
  const run = photoRun(5);
  m.messages = run.messages; m.media = run.media; m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  await open();
  // One selection is one album that still names the real total, but only the
  // first four members are painted: the tail keeps its place in the run and is
  // counted by the +1 overlay instead of taking a fifth cell and menu.
  expect(screen.getByRole("listitem", { name: "5 photos" })).toBeTruthy();
  expect(document.querySelectorAll("[data-chat-message]")).toHaveLength(4);
  expect(document.querySelector('[data-chat-message="photo-5"]')).toBeNull();
  expect(screen.getAllByRole("button", { name: "Options for your message" })).toHaveLength(4);
  const fourth = document.querySelector<HTMLElement>('[data-chat-message="photo-4"]')!;
  const more = fourth.querySelector(".fb-chat-run-more-badge");
  expect(more?.textContent).toBe("+1");
  expect(document.querySelectorAll(".fb-chat-run-more-badge")).toHaveLength(1);
  expect(await screen.findByRole("button", { name: "View photo, 1 more" })).toBeTruthy();
});
it("jumps a quote to the exact photo and rings it", async () => {
  const run = photoRun(3);
  m.messages = [...run.messages, { id: "reply", conversationId: "chat", authorId: "peer", recipientId: "account",
    body: "Which one?", messageType: "TEXT", createdAt: 9_000, replyToId: "photo-2",
    server: { eventId: "reply", sequence: 9 } }];
  m.media = run.media; m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  await open();
  const quote = screen.getByRole("button", { name: /Quoted message from you/ });
  await waitFor(() => expect(quote.querySelector("img.fb-chat-quote-thumb")).toBeTruthy());
  fireEvent.click(quote);
  const leader = document.querySelector<HTMLElement>('[data-chat-message="photo-2"]');
  await waitFor(() => expect(leader?.querySelector(".fb-chat-message")?.className).toMatch(/fb-chat-flash-[ab]/));
  expect(document.activeElement).toBe(leader);
});
it("offers no inline Remove while a photo send is still in flight", async () => {
  const run = photoRun(2);
  for (const message of run.messages) delete message.server;
  for (const attachment of run.media) attachment.state = "QUEUED";
  m.messages = run.messages; m.media = run.media; m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  await open();
  // A pending send paints one clock mark and no cancel action in the bubble.
  expect(screen.queryByRole("button", { name: "Remove pending photo" })).toBeNull();
  expect(document.querySelector(".fb-chat-status-sending")).toBeTruthy();
  expect(screen.queryByText("Sending…")).toBeNull();
});
it("removes only the selected failed pending photo", async () => {
  const run = photoRun(2);
  for (const message of run.messages) delete message.server;
  for (const attachment of run.media) attachment.state = "FAILED";
  m.messages = run.messages; m.media = run.media; m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  await open();
  const second = document.querySelector<HTMLElement>('[data-chat-message="photo-2"]')!;
  // Remove appears only once the send has actually failed, beside Retry.
  expect(within(second).getByRole("button", { name: "Retry" })).toBeTruthy();
  fireEvent.click(within(second).getByRole("button", { name: "Remove pending photo" }));
  await waitFor(() => expect(m.remove.mock.calls).toEqual([["account", "chat", "photo-2", false]]));
});
it("shows a prepared draft preview and revokes it when removed", async () => {
  const create = vi.fn(() => "blob:draft"), revoke = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
  m.prepare.mockResolvedValue({ bytes: new Uint8Array([1]).buffer, sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  await open();
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["x"], "p.jpg")] } });
  await waitFor(() => expect(screen.getByRole("button", { name: /^Review photo 1 of 1$/ })).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: /remove photo/i }));
  await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:draft"));
});
it("does not allow replacing an uncertain admission but lets the reader abandon it", async () => {
  m.prepare.mockResolvedValue({ bytes: new Uint8Array([1]).buffer, sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  m.send.mockRejectedValue(new Error("uncertain"));
  await open();
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["x"], "p.jpg")] } });
  await waitFor(() => expect(screen.getByText("1 photo ready. Tap one to review.")).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.send).toHaveBeenCalledTimes(1));
  // An uncertain admission owns the intake: the tray cannot be used to add a
  // replacement beside it. Abandoning it is not a replacement, so its own
  // Remove control stays available and drops the row.
  expect((screen.getByRole("button", { name: "Add attachment" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: /remove photo/i }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: /remove photo/i }));
  await waitFor(() => expect(screen.queryByRole("button", { name: /remove photo/i })).toBeNull());
});
it("does not show a deleted photo caption, image or send status", async () => {
  m.messages = [{ id: "message", conversationId: "chat", authorId: "account", recipientId: "peer", body: "old caption", unsentAt: 123, server: { eventId: "event", sequence: 1 } }];
  m.media = [{ id: "photo", messageId: "message", direction: "OUT", state: "READY", width: 2, height: 1, mime: "image/jpeg" }];
  await open();
  expect(screen.getByText("Message unsent")).toBeTruthy();
  expect(screen.queryByText("old caption")).toBeNull();
  expect(screen.queryByRole("img", { name: "Sent" })).toBeNull();
  expect(m.read).not.toHaveBeenCalled();
});
it("shows unavailable without downloading after known expiry", async () => {
  m.messages = [{ id: "message", conversationId: "chat", authorId: "peer", recipientId: "account", body: "", messageType: "MEDIA", server: { eventId: "event", sequence: 1 } }];
  m.media = [{ id: "photo", messageId: "message", direction: "IN", state: "EVICTED", width: 2, height: 1, mime: "image/jpeg", expiresAt: 1 }];
  await open();
  expect(await screen.findByText("Photo unavailable")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /download again/i })).toBeNull();
});
it("does not display a photo draft after the connection becomes a request", async () => {
  m.prepare.mockResolvedValue({ bytes: new Uint8Array([1]).buffer, sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  const app = <MemoryRouter initialEntries={["/connections/chat"]}><Routes><Route path="/connections/:conversationId" element={<MessagingThread />} /></Routes></MemoryRouter>;
  const rendered = render(app);
  await waitFor(() => expect(screen.queryByText("Opening messages…")).toBeNull());
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["x"], "p.jpg")] } });
  await waitFor(() => expect(screen.getByRole("button", { name: /^Review photo 1 of 1$/ })).toBeTruthy());
  m.view.mode = "REQUEST"; rendered.rerender(<MemoryRouter initialEntries={["/connections/chat"]}><Routes><Route path="/connections/:conversationId" element={<MessagingThread />} /></Routes></MemoryRouter>);
  expect(screen.queryByRole("button", { name: /^Review photo/ })).toBeNull();
});
it("lets a request-mode user remove a retained photo draft before sending text", async () => {
  m.prepare.mockResolvedValue({ bytes: new ArrayBuffer(1), sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  const rendered = await open();
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["x"], "p.jpg")] } });
  await screen.findByRole("button", { name: /^Review photo 1 of 1$/ });
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Hello again" } });
  m.view.mode = "REQUEST"; rendered.rerender(thread());
  expect(screen.queryByRole("button", { name: /^Review photo/ })).toBeNull();
  expect((screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Remove photo 1" }));
  expect((screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(false);
  expect(m.send).not.toHaveBeenCalled();
});

const received = (messageType?: string) => ({ id: "message", conversationId: "chat", authorId: "peer", recipientId: "account", body: "Caption", messageType, server: { eventId: "event", sequence: 1 } });
async function settleGeometry() { await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))); }); }
it.each([undefined, "MEDIA"])("never observes a caption as TEXT when classification is %s and metadata is absent", async (type) => {
  m.messages = [received(type)]; await open(); await settleGeometry();
  expect(m.receipt).not.toHaveBeenCalled(); // No eligible geometry, so no context lookup either.
  expect(m.observe).not.toHaveBeenCalled();
  expect(document.querySelector("[data-receipt-message]")).toBeNull();
});
it("observes authoritative TEXT geometry", async () => {
  m.messages = [received("TEXT")]; await open();
  await waitFor(() => expect(m.observe).toHaveBeenCalledWith("account", "chat", "authority", "message", expect.any(AbortSignal)));
});
it("observes MEDIA only after READY bytes have actually loaded, without a scroll", async () => {
  m.messages = [received("MEDIA")]; m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  m.media = [{ id: "photo", messageId: "message", direction: "IN", state: "READY", width: 2, height: 1, mime: "image/jpeg" }];
  await open(); const button = await screen.findByRole("button", { name: "View photo" });
  await settleGeometry(); expect(m.observe).not.toHaveBeenCalled();
  fireEvent.load(button.querySelector("img")!);
  await waitFor(() => expect(m.observe).toHaveBeenCalledWith("account", "chat", "authority", "message", expect.any(AbortSignal)));
});
it("marks an unknown queued message as unconfirmed and resends it through the sheet", async () => {
  m.messages = [{ ...received(), authorId: "account", recipientId: "peer", server: undefined }];
  m.outbox = [{ messageId: "message", status: "NEEDS_REVIEW", attempts: 0 }];
  await open();
  // The uncertainty is a mark, never visible prose, and it is not a send in
  // flight: no clock and no "Sending…" claim.
  expect(screen.queryByText("Needs review")).toBeNull();
  expect(screen.queryByText("Sending…")).toBeNull();
  expect(document.querySelector(".fb-chat-status-failed .sr-only")?.textContent).toBe("Delivery unconfirmed");
  // The row's Retry opens the resend sheet; the sheet's Retry is the send.
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  const dialog = screen.getByRole("dialog", { name: "Resend message" });
  expect(m.recover).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(m.recover).toHaveBeenCalledWith("account", "chat", "message"));
  expect(screen.queryAllByText("Text saved. Sending.")).toHaveLength(0);
});
it("shows the sent tick as soon as the server accepts, before the echo", async () => {
  m.messages = [{ ...received("TEXT"), authorId: "account", recipientId: "peer", server: undefined }];
  m.outbox = [{ messageId: "message", status: "SENDING", attempts: 1, accepted: true }];
  await open();
  const status = document.querySelector<HTMLElement>(".fb-chat-message-status")!;
  expect(within(status).getByRole("img", { name: "Sent" })).toBeTruthy();
  expect(screen.queryByText("Sending…")).toBeNull();
});
it("lets the user remove an unknown queued message without sending it", async () => {
  m.messages = [{ ...received(), authorId: "account", recipientId: "peer", server: undefined }];
  m.outbox = [{ messageId: "message", status: "NEEDS_REVIEW", attempts: 0 }]; await open();
  // The resend sheet's second action is still Delete for me, and it removes the
  // local copy only.
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  const dialog = screen.getByRole("dialog", { name: "Resend message" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete for me" }));
  await waitFor(() => expect(m.remove).toHaveBeenCalledWith("account", "chat", "message", false));
  expect(m.recover).not.toHaveBeenCalled();
});
it("removes a quarantined message from its row without sending it", async () => {
  m.messages = [{ ...received(), authorId: "account", recipientId: "peer", server: undefined }];
  m.outbox = [{ messageId: "message", status: "NEEDS_REVIEW", attempts: 0 }]; await open();
  // A quarantined row carries the same local Delete for me the sheet offers.
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(m.remove).toHaveBeenCalledWith("account", "chat", "message", false));
  expect(m.recover).not.toHaveBeenCalled();
});
it("keeps a one-character message's time and tick inside its text line", async () => {
  m.messages = [{ ...received("TEXT"), id: "message", body: "a", authorId: "account", recipientId: "peer",
    createdAt: Date.now(), readByPeer: true }];
  await open();
  const bubble = document.querySelector<HTMLElement>('[data-chat-message="message"] .fb-chat-message')!;
  const paragraph = bubble.querySelector(".fb-chat-message-text");
  expect(paragraph?.textContent?.startsWith("a")).toBe(true);
  // Structural proof of one line: the receipt (time + tick) is the paragraph's
  // own descendant, not a second block directly under the bubble.
  expect(paragraph?.querySelector(".fb-chat-message-status")).toBeTruthy();
  expect(paragraph?.querySelector(".fb-chat-time")).toBeTruthy();
  expect(paragraph?.querySelector(".fb-chat-ticks")).toBeTruthy();
  expect(Array.from(bubble.children).some((child) => child.classList.contains("fb-chat-message-status"))).toBe(false);
});
it("allows retrying a failed photo upload after the text echo already arrived", async () => {
  m.messages = [{ ...received("MEDIA"), authorId: "account", recipientId: "peer" }];
  m.media = [{ id: "photo", messageId: "message", direction: "OUT", state: "FAILED", width: 2, height: 1, mime: "image/jpeg" }];
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(m.refresh).toHaveBeenCalledWith("account"));
  expect(m.send).not.toHaveBeenCalled();
  expect(m.retry).not.toHaveBeenCalled();
});
it("retries the failed message's stable identity only after an explicit click, not a generic sync", async () => {
  m.messages = [{ ...received("TEXT"), authorId: "account", recipientId: "peer", server: undefined }];
  m.outbox = [{ messageId: "message", status: "FAILED", attempts: 2 }];
  await open();
  expect(m.retry).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(m.retry).toHaveBeenCalledWith("account", "chat", "message"));
  expect(m.refresh).not.toHaveBeenCalled();
  expect(m.recover).not.toHaveBeenCalled();
  expect(screen.getByText("Caption")).toBeTruthy();
});
it("keeps a refused explicit retry failed and explains the failure without duplicating a send", async () => {
  m.messages = [{ ...received("TEXT"), authorId: "account", recipientId: "peer", server: undefined }];
  m.outbox = [{ messageId: "message", status: "FAILED", attempts: 2 }];
  m.retry.mockRejectedValue(new Error("synthetic boundary refusal"));
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Could not retry. Try again.")).toBeTruthy();
  // The refusal stays a failed mark: its sr-only meaning names the failure,
  // never a visible sentence, and nothing claims a send in flight.
  expect(document.querySelector(".fb-chat-status-failed .sr-only")?.textContent).toBe("Message not sent");
  expect(screen.queryByText("Sending…")).toBeNull();
  expect(screen.getByText("Caption")).toBeTruthy();
  expect(m.retry).toHaveBeenCalledTimes(1);
  expect(m.send).not.toHaveBeenCalled();
  expect(m.recover).not.toHaveBeenCalled();
});
it.each(["QUEUED", "FAILED"])("does not offer a remote download for an unuploaded %s photo with missing local bytes", async (state) => {
  m.messages = [{ ...received("MEDIA"), authorId: "account", recipientId: "peer", server: undefined }];
  m.media = [{ id: "photo", messageId: "message", direction: "OUT", state, width: 2, height: 1, mime: "image/jpeg" }];
  await open(); await settleGeometry(); expect(screen.queryByRole("button", { name: "Download again" })).toBeNull();
});
it("closes an open photo when an unsend arrives in the same thread", async () => {
  m.messages = [received("MEDIA")]; m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  m.media = [{ id: "photo", messageId: "message", direction: "IN", state: "READY", width: 2, height: 1, mime: "image/jpeg" }];
  const rendered = await open(); fireEvent.click(await screen.findByRole("button", { name: "View photo" }));
   expect(await screen.findByRole("dialog", { name: "Photo viewer" })).toBeTruthy();
  m.messages = [{ ...received("MEDIA"), body: "", unsentAt: 1 }]; m.chat.revision++;
  rendered.rerender(thread());
   await waitFor(() => expect(screen.queryByRole("dialog", { name: "Photo viewer" })).toBeNull());
});
it("can retry preparation after relationship loss aborted a draft", async () => {
  let resolve!: (value: unknown) => void; m.prepare.mockReturnValue(new Promise((done) => { resolve = done; }));
  const rendered = await open();
  const strip = () => screen.getByRole("group", { name: "1 photo to send" });
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["x"], "p.jpg")] } });
  // The staged tray's own pending line is what the reader sees while the codec runs.
  expect(within(strip()).getByText("Preparing attachments…")).toBeTruthy();
  m.view.mode = "REQUEST"; rendered.rerender(thread());
  await act(async () => { resolve({ bytes: new ArrayBuffer(1), mime: "image/jpeg", width: 2, height: 1 }); });
  m.view.mode = "CONNECTED"; rendered.rerender(thread());
  expect(within(strip()).queryByText("Preparing attachments…")).toBeNull();
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
});
it("prepares a photo from the merged media picker on Android instead of the removed native row", async () => {
  vi.spyOn(Capacitor, "getPlatform").mockReturnValue("android");
  const source = new File(["x"], "photo.jpg", { type: "image/jpeg" });
  m.prepare.mockResolvedValue({ bytes: new ArrayBuffer(1), sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  await open();
  chooseAttachment("Photos and videos");
  fireEvent.change(screen.getByLabelText("Choose photos or videos"), { target: { files: [source] } });
  await screen.findByRole("button", { name: /^Review photo 1 of 1$/ });
  // The old "Photos" menu row opened the native multi-pick and imported each
  // URI before preparing; the merged picker hands its File straight to the
  // shared preparation lane, so no native grant is requested here.
  expect(m.choose).not.toHaveBeenCalled();
  expect(m.import).not.toHaveBeenCalled();
  expect(m.prepare).toHaveBeenCalledWith(source);
});
it("stages a bulk pick, reviews it in the shared viewer, and sends one message per photo", async () => {
  const files = ["p1", "p2", "p3"].map((name) => new File(["x"], `${name}.jpg`, { type: "image/jpeg" }));
  m.prepare.mockImplementation(async (source: File) => ({
    bytes: new ArrayBuffer(1), sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1, name: source.name }));
  await open();
  chooseAttachment("Photos and videos");
  const media = screen.getByLabelText("Choose photos or videos") as HTMLInputElement;
  // The merged picker asks for a real bulk selection (stills and clips in one
  // pick), and the tray keeps the order it returned them in.
  expect(media.multiple).toBe(true);
  expect(media.getAttribute("accept")).toBe("image/*,video/*");
  fireEvent.change(media, { target: { files } });
  await screen.findByRole("button", { name: "Review photo 3 of 3" });
  expect(screen.getByText("3 photos ready. Tap one to review.")).toBeTruthy();
  // Reviewing reuses the shared photo viewer over the staged items.
  fireEvent.click(screen.getByRole("button", { name: "Review photo 2 of 3" }));
  expect(screen.getByRole("dialog", { name: "Photo viewer" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close photo viewer" }));
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.send).toHaveBeenCalledTimes(3));
  expect(m.send.mock.calls.map((call) => (call[4] as { width: number }).width)).toEqual([2, 2, 2]);
  await waitFor(() => expect(screen.queryByRole("button", { name: /^Review photo/ })).toBeNull());
});
it("stages a mixed photo and video pick and sends each through its own lane", async () => {
  m.prepare.mockResolvedValue({ bytes: new ArrayBuffer(1), sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  m.upload.mockResolvedValue({ key: "files/account/chat/clip.mp4", name: "clip.mp4", mime: "video/mp4", byteSize: 12, kind: "video" });
  await open();
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [
    new File(["x"], "p.jpg", { type: "image/jpeg" }),
    new File(["video"], "clip.mp4", { type: "video/mp4" }),
  ] } });
  await screen.findByText("2 attachments ready. Tap a photo to review.");
  // Only the photo goes through the canonical image preparation lane.
  expect(m.prepare).toHaveBeenCalledTimes(1);
  // A video has no fabricated poster, so it offers no review frame.
  expect(screen.getByRole("button", { name: /^Review photo 1 of 1$/ })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Both" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.send).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  expect(m.upload).toHaveBeenCalledTimes(1);
  const body = String(m.text.mock.calls[0]?.[3]);
  expect(body.startsWith("norfold-file:v1:")).toBe(true);
  // The caption rides the first item that actually left. The photo leaves
  // first, so the photo carries it and the clip's own body stays bare.
  expect(String(m.send.mock.calls[0]?.[3])).toBe("Both");
  expect(body).not.toContain("Both");
  expect(m.send.mock.calls[0]?.[4]).toMatchObject({ width: 2 });
});
it("sends a picked animated GIF as the GIF instead of flattening it into a still", async () => {
  m.prepare.mockResolvedValue({ bytes: new Uint8Array(buildPng(32, 16)).buffer, sha256: "a".repeat(64),
    mime: "image/png", byteSize: buildPng(32, 16).length, width: 32, height: 16 });
  m.upload.mockResolvedValue({ key: "files/account/chat/party.gif", name: "party.gif", mime: "image/gif", byteSize: 33, kind: "document" });
  await open();
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [
    new File([new Uint8Array(buildGif(32, 16, { animated: true }))], "party.gif", { type: "image/gif" }),
  ] } });
  await screen.findByText("1 attachment ready. Tap one to review.");
  // The still codec never sees an animated source: it returns one frame.
  expect(m.prepare).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  expect(m.send).not.toHaveBeenCalled();
  expect(m.upload).toHaveBeenCalledTimes(1);
  const sent = m.upload.mock.calls[0]?.[0] as File;
  expect(sent.type).toBe("image/gif");
  // The frames survive the private file lane's sanitizer.
  expect(sniffImage(new Uint8Array(await sent.arrayBuffer()))).toBe("gif-animated");
});
it("keeps a picked still on the photo lane, animated or not", async () => {
  m.prepare.mockResolvedValue({ bytes: new Uint8Array(buildPng(32, 16)).buffer, sha256: "a".repeat(64),
    mime: "image/png", byteSize: buildPng(32, 16).length, width: 32, height: 16 });
  await open();
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [
    new File([new Uint8Array(buildPng(32, 16))], "p.png", { type: "image/png" }),
  ] } });
  await screen.findByText("1 photo ready. Tap one to review.");
  expect(m.prepare).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.send).toHaveBeenCalledTimes(1));
  expect(m.upload).not.toHaveBeenCalled();
});
it("keeps a refused document and its stored object for a retry instead of dropping the file", async () => {
  m.upload.mockResolvedValue({ key: "files/account/chat/notes.pdf", name: "notes.pdf", mime: "application/pdf", byteSize: 3, kind: "pdf" });
  m.text.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("saved");
  await open();
  fireEvent.change(screen.getByLabelText("Choose documents or audio"), { target: { files: [new File(["pdf"], "notes.pdf", { type: "application/pdf" })] } });
  // Picking a document is local work: it stages in the composer and uploads
  // only when the reader sends.
  await screen.findByText("1 attachment ready. Tap Send to share.");
  expect(m.upload).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Those attachments could not all be saved. The unsent ones are still here.");
  // The row and the stored object survive the refusal; nothing is deleted
  // before the retry the reader is offered.
  expect(await screen.findByText("1 attachment ready. Tap Send to share.")).toBeTruthy();
  expect(m.removeFile).not.toHaveBeenCalled();
  const identity = m.text.mock.calls[0]?.[6];
  const instant = m.text.mock.calls[0]?.[8];
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  // Same message and same object: no second upload, no re-pick.
  expect(m.text.mock.calls[1]?.[6]).toBe(identity);
  expect(m.text.mock.calls[1]?.[8]).toBe(instant);
  expect(String(m.text.mock.calls[1]?.[3])).toBe(String(m.text.mock.calls[0]?.[3]));
  expect(m.upload).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByText(/attachment ready/i)).toBeNull());
});
it("keeps a staged video's identity and composition instant across a retry", async () => {
  m.upload.mockResolvedValue({ key: "files/account/chat/clip.mp4", name: "clip.mp4", mime: "video/mp4", byteSize: 12, kind: "video" });
  m.text.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("saved");
  await open();
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["video"], "clip.mp4", { type: "video/mp4" })] } });
  await screen.findByText("1 attachment ready. Tap Send to share.");
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "First caption" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  const identity = m.text.mock.calls[0]?.[6];
  const instant = m.text.mock.calls[0]?.[8];
  expect(typeof identity).toBe("string");
  expect(typeof instant).toBe("number");
  // A refused send keeps the object it stored: the item stays for retry and
  // resends those bytes instead of re-uploading a file the picker may no
  // longer reach.
  expect(m.removeFile).not.toHaveBeenCalled();
  await screen.findByText("1 attachment ready. Tap Send to share.");
  // Text typed after the failure is newer intent: the retry still sends the
  // caption its first attempt stored, and the newer words stay in the field.
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Edited after failure" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  expect(m.text.mock.calls[1]?.[6]).toBe(identity);
  expect(m.text.mock.calls[1]?.[8]).toBe(instant);
  expect(m.text.mock.calls[1]?.[3]).toBe(m.text.mock.calls[0]?.[3]);
  // One upload for both attempts: the retry reuses the stored object.
  expect(m.upload).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText("Message")).toHaveProperty("value", "Edited after failure");
});
it("releases a refused file's stored object when the screen is left", async () => {
  m.upload.mockResolvedValue({ key: "files/account/chat/notes.pdf", name: "notes.pdf", mime: "application/pdf", byteSize: 3, kind: "pdf" });
  m.text.mockRejectedValueOnce(new Error("offline"));
  const rendered = await open();
  fireEvent.change(screen.getByLabelText("Choose documents or audio"), { target: { files: [new File(["pdf"], "notes.pdf", { type: "application/pdf" })] } });
  await screen.findByText("1 attachment ready. Tap Send to share.");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Those attachments could not all be saved. The unsent ones are still here.");
  await screen.findByText("1 attachment ready. Tap Send to share.");
  // The object is kept only while this tray can retry it.
  expect(m.removeFile).not.toHaveBeenCalled();
  rendered.unmount();
  // Leaving removes that retry surface: the kept object must not outlive it.
  expect(m.removeFile).toHaveBeenCalledWith("files/account/chat/notes.pdf");
});
it("clears a retried document's caption when the draft ends in whitespace", async () => {
  m.upload.mockResolvedValue({ key: "files/account/chat/notes.pdf", name: "notes.pdf", mime: "application/pdf", byteSize: 3, kind: "pdf" });
  m.text.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("saved");
  await open();
  const field = screen.getByLabelText("Message");
  // A mobile keyboard leaves a trailing space behind. The admission compares
  // the untrimmed draft, so the stored caption has to be that same string.
  fireEvent.change(field, { target: { value: "see the notes " } });
  fireEvent.change(screen.getByLabelText("Choose documents or audio"), { target: { files: [new File(["pdf"], "notes.pdf", { type: "application/pdf" })] } });
  await screen.findByText("1 attachment ready. Tap Send to share.");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Those attachments could not all be saved. The unsent ones are still here.");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(2));
  // The retry carried its caption; nothing of it stays behind to be sent twice.
  await waitFor(() => expect(field).toHaveProperty("value", ""));
  expect(String(m.text.mock.calls[1]?.[3])).toContain("see the notes");
  // One message: the retry reused the identity of the refused attempt.
  expect(m.text.mock.calls[1]?.[6]).toBe(m.text.mock.calls[0]?.[6]);
});
it("stamps an attachment sent after a refused row with the new send instant", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  m.prepare.mockResolvedValue({ bytes: new ArrayBuffer(1), sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  m.upload.mockResolvedValue({ key: "files/account/chat/notes.pdf", name: "notes.pdf", mime: "application/pdf", byteSize: 3, kind: "pdf" });
  m.text.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("saved");
  await open();
  fireEvent.change(screen.getByLabelText("Choose documents or audio"), { target: { files: [new File(["pdf"], "notes.pdf", { type: "application/pdf" })] } });
  await screen.findByText("1 attachment ready. Tap Send to share.");
  // A photo joins the same batch before the first press, so it is still waiting
  // when the document is refused.
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["x"], "p.jpg", { type: "image/jpeg" })] } });
  await screen.findByRole("button", { name: /^Review photo 1 of 1$/ });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Those attachments could not all be saved. The unsent ones are still here.");
  const refusedAt = m.text.mock.calls[0]?.[8] as number;
  // Half an hour later the reader retries the tray: the refused row keeps its
  // first instant, the photo it never reached is stamped with this press.
  now += 30 * 60_000;
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.send).toHaveBeenCalledTimes(1));
  const photoAt = m.send.mock.calls[0]?.[7] as number;
  expect(photoAt).toBe(now);
  expect(photoAt).not.toBe(refusedAt);
  expect(m.text.mock.calls[1]?.[8]).toBe(refusedAt);
});
it("does not stage a non-photo, non-video file chosen through the attachment picker", async () => {
  await open();
  fireEvent.change(screen.getByLabelText("Photo file input"), { target: { files: [new File(["x"], "notes.pdf", { type: "application/pdf" })] } });
  await waitFor(() => expect(screen.getByText("Only photos and videos can be added here.")).toBeTruthy());
  expect(m.prepare).not.toHaveBeenCalled();
  expect(screen.queryByRole("group", { name: /to send/ })).toBeNull();
});
it("stages a document as a named chip inside the composer and removes it without uploading", async () => {
  await open();
  fireEvent.change(screen.getByLabelText("Choose documents or audio"), {
    target: { files: [new File(["pdf"], "quarterly-notes.pdf", { type: "application/pdf" })] },
  });
  const name = await screen.findByText("quarterly-notes.pdf");
  // A document is a named chip beside the shared glyph, not a photo tile, and
  // it lives in the composer surface rather than a strip above it.
  expect(name.closest(".fb-chat-photo-slot")?.getAttribute("data-kind")).toBe("file");
  expect(name.closest(".fb-peer-composer")).toBeTruthy();
  // Nothing is stored until the reader sends, so discarding the chip leaves no
  // object behind.
  expect(m.upload).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Remove attachment 1" }));
  expect(screen.queryByText("quarterly-notes.pdf")).toBeNull();
  expect(m.upload).not.toHaveBeenCalled();
  expect(m.text).not.toHaveBeenCalled();
});
it("refuses a video chosen in a message request without staging or uploading it", async () => {
  m.view.mode = "REQUEST";
  await open();
  // The intake, not the control, is the authority: a pick that still arrives
  // in a request must be refused instead of filling a tray Send can never
  // accept.
  fireEvent.change(screen.getByLabelText("Choose photos or videos"), { target: { files: [new File(["v"], "clip.mp4", { type: "video/mp4" })] } });
  await waitFor(() => expect(screen.getByText("Photos and videos are available when you're friends.")).toBeTruthy());
  expect(screen.queryByRole("group", { name: /to send/ })).toBeNull();
  expect(m.upload).not.toHaveBeenCalled();
});
it("refuses a late document pick while another attachment is still sending", async () => {
  // The video send owns the composer when the already-open document picker
  // resolves; its late result must not enter the tray or upload.
  m.upload.mockReturnValue(new Promise(() => {}));
  await open();
  fireEvent.change(screen.getByLabelText("Choose photos or videos"), { target: { files: [new File(["v"], "clip.mp4", { type: "video/mp4" })] } });
  await screen.findByText("1 attachment ready. Tap Send to share.");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(m.upload).toHaveBeenCalledTimes(1));
  fireEvent.change(screen.getByLabelText("Choose documents or audio"), { target: { files: [new File(["x"], "notes.pdf", { type: "application/pdf" })] } });
  await waitFor(() => expect(screen.getByText("Wait for the current send to finish before adding an attachment.")).toBeTruthy());
  // Only the clip that was already staged is in the tray.
  expect(document.querySelectorAll(".fb-chat-photo-slot")).toHaveLength(1);
  expect(m.upload).toHaveBeenCalledTimes(1);
});
it("survives a projection refresh while a picked photo is still being prepared", async () => {
  const source = new File(["x"], "photo.jpg", { type: "image/jpeg" });
  let finish!: (value: unknown) => void;
  m.prepare.mockReturnValue(new Promise((done) => { finish = done; }));
  await open();
  chooseAttachment("Photos and videos");
  fireEvent.change(screen.getByLabelText("Choose photos or videos"), { target: { files: [source] } });
  // The app backgrounds while the picked File is still being prepared, and the
  // projection refresh that runs on resume drops the cached view. The selection
  // must survive it. (The removed "Photos" row parked a native picker grant
  // here instead; the merged picker owns no grant to lose.)
  await act(async () => { m.view = { ...m.view, mode: "REQUEST" }; });
  await act(async () => { m.view = { ...m.view, mode: "CONNECTED" }; });
  await act(async () => {
    finish({ bytes: new ArrayBuffer(1), sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  });
  expect(await screen.findByRole("button", { name: /^Review photo 1 of 1$/ })).toBeTruthy();
});
it("ignores a late local read after leaving the thread without allocating a URL", async () => {
  let resolve!: (bytes: ArrayBuffer) => void; m.read.mockReturnValue(new Promise((done) => { resolve = done; }));
  m.messages = [received("MEDIA")];
  m.media = [{ id: "photo", messageId: "message", direction: "IN", state: "READY", width: 2, height: 1, mime: "image/jpeg" }];
  const rendered = await open(); await waitFor(() => expect(m.read).toHaveBeenCalledTimes(1));
  rendered.unmount(); await act(async () => { resolve(new ArrayBuffer(1)); });
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});
it("retains an independent viewer copy when the local thumbnail is evicted and releases every URL on exit", async () => {
  let sequence = 0; vi.mocked(URL.createObjectURL).mockImplementation(() => `blob:owned-${++sequence}`);
  m.messages = [received("MEDIA")]; m.read.mockResolvedValue(new ArrayBuffer(1));
  m.media = [{ id: "photo", messageId: "message", direction: "IN", state: "READY", width: 2, height: 1, mime: "image/jpeg", expiresAt: Date.now() + 100000 }];
  const rendered = await open(); fireEvent.click(await screen.findByRole("button", { name: "View photo" }));
  m.media = [{ ...(m.media[0] as object), state: "EVICTED" }]; m.chat.revision++; rendered.rerender(thread());
  // The engine correctly makes the background transcript inert while open.
  await screen.findByText("Download again");
  expect(screen.getByRole("dialog", { name: "Photo viewer" })).toBeTruthy();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:owned-1");
  expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:owned-2");
  rendered.unmount(); expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:owned-2");
});
it("saves the conversation photo from its durable record and the bytes the viewer holds", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  m.messages = [received("MEDIA")];
  m.media = [{ id, messageId: "message", direction: "IN", state: "READY", width: 2, height: 1,
    mime: "image/jpeg", byteSize: 4, expiresAt: Date.now() + 100_000 }];
  m.read.mockResolvedValue(new Uint8Array([1, 2, 3, 4]).buffer);
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "View photo" }));
  const viewer = await screen.findByRole("dialog", { name: "Photo viewer" });
  fireEvent.click(await within(viewer).findByRole("button", { name: "Download Conversation photo" }));

  await waitFor(() => expect(m.exportPhoto).toHaveBeenCalledTimes(1));
  const [record, options] = m.exportPhoto.mock.calls[0]! as [unknown, { bytes: ArrayBuffer; objectUrl: string }];
  // The exact durable row the loaded media list holds, never a message marker.
  expect(record).toBe(m.media[0]);
  expect(new Uint8Array(options.bytes)).toEqual(new Uint8Array([1, 2, 3, 4]));
  // The web anchor gets the viewer's own blob URL, never a signed Storage URL.
  expect(options.objectUrl).toBe("blob:test");
  await waitFor(() => expect(screen.getByTestId("live-region-announcement").textContent).toBe("Saved to Downloads."));
  expect(screen.getByRole("dialog", { name: "Photo viewer" })).toBeTruthy();
});
it("never offers a save for the staged draft the viewer is reviewing", async () => {
  m.prepare.mockResolvedValue({ bytes: new ArrayBuffer(1), sha256: "a".repeat(64), mime: "image/jpeg", byteSize: 1, width: 2, height: 1 });
  await open();
  chooseAttachment("Photos and videos");
  fireEvent.change(screen.getByLabelText("Choose photos or videos"), { target: { files: [new File(["x"], "p.jpg", { type: "image/jpeg" })] } });
  fireEvent.click(await screen.findByRole("button", { name: "Review photo 1 of 1" }));
  const viewer = await screen.findByRole("dialog", { name: "Photo viewer" });
  // A staged item is local and has no durable attachment record behind it.
  expect(within(viewer).queryByRole("button", { name: /^Download / })).toBeNull();
  expect(m.exportPhoto).not.toHaveBeenCalled();
});
it("announces the mapped refusal and keeps the viewer usable when a photo save fails", async () => {
  const id = "22222222-2222-4222-8222-222222222222";
  m.messages = [received("MEDIA")];
  m.media = [{ id, messageId: "message", direction: "IN", state: "READY", width: 2, height: 1,
    mime: "image/jpeg", byteSize: 4, expiresAt: Date.now() + 100_000 }];
  m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  m.exportPhoto.mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "BUSY" }));
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "View photo" }));
  const viewer = await screen.findByRole("dialog", { name: "Photo viewer" });
  fireEvent.click(await within(viewer).findByRole("button", { name: "Download Conversation photo" }));

  await waitFor(() => expect(screen.getByTestId("live-region-announcement").textContent)
    .toBe("Another file action is still running. Try again in a moment."));
  // A refusal never closes the viewer, and the control settles back to idle.
  expect(screen.getByRole("dialog", { name: "Photo viewer" })).toBeTruthy();
  expect(within(viewer).getByRole("button", { name: "Download Conversation photo" })).toHaveProperty("disabled", false);
});
it("saves once when Download is pressed twice before the first save settles", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  m.messages = [received("MEDIA")];
  m.media = [{ id, messageId: "message", direction: "IN", state: "READY", width: 2, height: 1,
    mime: "image/jpeg", byteSize: 4, expiresAt: Date.now() + 100_000 }];
  m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  let finish!: (result: { status: "saved"; location: "downloads" }) => void;
  m.exportPhoto.mockReturnValue(new Promise<{ status: "saved"; location: "downloads" }>((resolve) => { finish = resolve; }));
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "View photo" }));
  const viewer = await screen.findByRole("dialog", { name: "Photo viewer" });
  const download = await within(viewer).findByRole("button", { name: "Download Conversation photo" });
  fireEvent.click(download);
  fireEvent.click(download);

  await waitFor(() => expect(m.exportPhoto).toHaveBeenCalledTimes(1));
  expect(within(viewer).getByRole("button", { name: "Saving Conversation photo" })).toHaveProperty("disabled", true);
  await act(async () => { finish({ status: "saved", location: "downloads" }); });
  await waitFor(() => expect(within(viewer).getByRole("button", { name: "Download Conversation photo" })).toHaveProperty("disabled", false));
  expect(m.exportPhoto).toHaveBeenCalledTimes(1);
});
it("makes permanent-unavailable downloads opaque while a transient failure stays retryable", async () => {
  m.messages = [received("MEDIA")];
  m.media = [{ id: "photo", messageId: "message", direction: "IN", state: "EVICTED", width: 2, height: 1, mime: "image/jpeg", expiresAt: Date.now() + 100000 }];
  m.download.mockRejectedValueOnce(new Error("synthetic network failure")).mockRejectedValueOnce(new PhotoUnavailableError());
  await open(); fireEvent.click(await screen.findByRole("button", { name: "Download again" }));
  await screen.findByText("Could not load photo.");
  fireEvent.click(screen.getByRole("button", { name: "Download again" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Download again" })).toBeNull());
  expect(screen.getByText("Photo unavailable")).toBeTruthy();
  expect(screen.queryByText(/synthetic network/)).toBeNull();
});

it("opens a single photo at its real place by reading photos the thread had not loaded", async () => {
  let sequence = 0; vi.mocked(URL.createObjectURL).mockImplementation(() => `blob:single-${++sequence}`);
  m.messages = [
    { ...received("MEDIA"), id: "first" },
    { ...received("MEDIA"), id: "second" },
  ];
  m.media = ["first", "second"].map((messageId) => ({ id: `photo-${messageId}`, messageId, direction: "IN", state: "READY", width: 2, height: 1, mime: "image/jpeg" }));
  // The first photo has not been read yet (it sits outside the lazy margin),
  // so the screen only holds the second one when the viewer opens.
  let firstRead = false;
  m.read.mockImplementation(async (_account, id) => {
    if (id === "photo-first" && !firstRead) { firstRead = true; return null; }
    return new ArrayBuffer(1);
  });
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "View photo" }));
  const viewer = await screen.findByRole("dialog", { name: "Photo viewer" });
  await waitFor(() => expect(within(viewer).getByText("Photo 2 of 2")).toBeTruthy());
});

it("opens the available conversation sequence and removes access immediately on relationship loss", async () => {
  let sequence = 0; vi.mocked(URL.createObjectURL).mockImplementation(() => `blob:gallery-${++sequence}`);
  m.messages = [
    { ...received("MEDIA"), id: "first" },
    { ...received("MEDIA"), id: "unsent", unsentAt: 1 },
    { ...received("MEDIA"), id: "second" },
    { ...received("MEDIA"), id: "missing" },
  ];
  m.media = ["first", "unsent", "second", "missing"].map((messageId) => ({ id: `photo-${messageId}`, messageId, direction: "IN", state: "READY", width: 2, height: 1, mime: "image/jpeg" }));
  m.read.mockImplementation(async (_account, id) => id === "photo-missing" ? null : new ArrayBuffer(1));
  const rendered = await open();
  await waitFor(() => expect(screen.getAllByRole("button", { name: "View photo" })).toHaveLength(2));
  fireEvent.click(screen.getAllByRole("button", { name: "View photo" })[1]!);
  expect(await screen.findByText("Photo 2 of 2")).toBeTruthy();
  expect(m.read).not.toHaveBeenCalledWith("account", "photo-unsent");
  fireEvent.click(screen.getByRole("button", { name: "Previous photo" }));
  await screen.findByText("Photo 1 of 2");
  m.view.mode = "REQUEST"; rendered.rerender(thread());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "View photo" })).toBeNull();
  expect(m.download).not.toHaveBeenCalled();
});

it("opens the available photo sequence from Media and removes the gallery on relationship loss", async () => {
  m.messages=[{...received("MEDIA"),id:"first"},{...received("MEDIA"),id:"removed",unsentAt:1},{...received("MEDIA"),id:"second"}];
  m.media=["first","removed","second"].map(messageId=>({id:`photo-${messageId}`,messageId,direction:"IN",state:"READY",width:2,height:1,mime:"image/jpeg"}));
  m.read.mockResolvedValue(new ArrayBuffer(1));const rendered=await open();
  await waitFor(()=>expect(screen.getAllByRole("button",{name:"View photo"})).toHaveLength(2));
  fireEvent.click(screen.getByRole("button",{name:"Conversation options"}));
  fireEvent.click(screen.getByRole("button",{name:"Media"}));
  const panel=screen.getByRole("dialog",{name:"Conversation media"});
  await waitFor(()=>expect(within(panel).getAllByRole("button",{name:"View photo"})).toHaveLength(2));
  fireEvent.click(within(panel).getAllByRole("button",{name:"View photo"})[1]!);
  await screen.findByText("Photo 2 of 2");
  fireEvent.click(screen.getByRole("button",{name:"Close photo viewer"}));
  await waitFor(()=>expect(screen.queryByText("Photo 2 of 2")).toBeNull());
  expect(screen.getByRole("dialog",{name:"Conversation media"})).toBeTruthy();
  m.view.mode="REQUEST";rendered.rerender(thread());
  expect(within(panel).queryByRole("button",{name:"View photo"})).toBeNull();
  expect(within(panel).getByText("Photos are available when you're friends.")).toBeTruthy();
  expect(m.read).not.toHaveBeenCalledWith("account","photo-removed");
});

it("removes an unsent noncurrent photo from the open gallery and revokes its independent URL", async () => {
  let sequence = 0; vi.mocked(URL.createObjectURL).mockImplementation(() => `blob:unsend-${++sequence}`);
  m.messages = [{ ...received("MEDIA"), id: "first" }, { ...received("MEDIA"), id: "second" }];
  m.media = ["first", "second"].map((messageId) => ({ id: `photo-${messageId}`, messageId, direction: "IN", state: "READY", width: 2, height: 1, mime: "image/jpeg" }));
  m.read.mockResolvedValue(new ArrayBuffer(1));
  const rendered = await open();
  await waitFor(() => expect(screen.getAllByRole("button", { name: "View photo" })).toHaveLength(2));
  fireEvent.click(screen.getAllByRole("button", { name: "View photo" })[1]!);
  await screen.findByText("Photo 2 of 2");
  m.messages = [{ ...received("MEDIA"), id: "first", unsentAt: 1 }, { ...received("MEDIA"), id: "second" }];
  m.chat.revision++; rendered.rerender(thread());
  await screen.findByText("Photo 1 of 1");
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:unsend-3");
  expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:unsend-4");
  fireEvent.click(screen.getByRole("button", { name: "Close photo viewer" }));
  await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:unsend-4"));
});

/** One stored Klipy body row. The body carries the picker-kind fragment. */
function klipyRow(id: string, body: string, extras: Record<string, unknown> = {}) {
  return { id, conversationId: "chat", authorId: "peer", recipientId: "account", body,
    messageType: "TEXT" as const, server: { eventId: `event-${id}`, sequence: 1 }, ...extras };
}
function seedKlipyRecent(item: { kind: "gifs" | "stickers"; slug: string; title: string; mediaUrl: string; previewUrl: string }) {
  localStorage.setItem(EXPRESSION_RECENTS_KEY, JSON.stringify([{ type: "klipy", key: `klipy:${item.kind}:${item.slug}`, item }]));
}
async function pickRecent(title: string) {
  fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
  fireEvent.click(screen.getByRole("button", { name: `Recent ${title}` }));
}

it("sends a sticker as its provider URL tagged with the picker kind", async () => {
  seedKlipyRecent({ kind: "stickers", slug: "sticker-a", title: "Sticker A",
    mediaUrl: "https://media.klipy.com/s.webp", previewUrl: "https://media.klipy.com/s.png" });
  await open();
  await pickRecent("Sticker A");
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  // The kind rides the fragment; the whole body is still the provider URL.
  expect(m.text.mock.calls[0]?.[3]).toBe("https://media.klipy.com/s.webp#norfold-media=sticker");
  const img = document.querySelector("img.fb-chat-klipy") as HTMLImageElement;
  expect(img.getAttribute("data-media-kind")).toBe("sticker");
  expect(img.getAttribute("alt")).toBe("Sticker");
  const label = screen.getByText("Sticker");
  expect(label.className).toBe("fb-chat-expressive-kind");
  expect(label.closest(".fb-chat-message-status")).toBeTruthy();
  // The marker is never rendered, and no media lane moved bytes for it.
  expect(screen.queryByText(/norfold-media/)).toBeNull();
  expect(m.upload).not.toHaveBeenCalled();
  expect(m.send).not.toHaveBeenCalled();
  expect(m.download).not.toHaveBeenCalled();
});

it("sends a GIF tagged as a GIF and labels it beside the time", async () => {
  seedKlipyRecent({ kind: "gifs", slug: "gif-a", title: "Gif A",
    mediaUrl: "https://media.klipy.com/a.gif", previewUrl: "https://media.klipy.com/a.png" });
  await open();
  await pickRecent("Gif A");
  await waitFor(() => expect(m.text).toHaveBeenCalledTimes(1));
  expect(m.text.mock.calls[0]?.[3]).toBe("https://media.klipy.com/a.gif#norfold-media=gif");
  expect(document.querySelector("img.fb-chat-klipy")?.getAttribute("data-media-kind")).toBe("gif");
  expect(screen.getByText("GIF").className).toBe("fb-chat-expressive-kind");
});

it("labels a received Klipy row and still offers no Copy for it", async () => {
  m.messages = [klipyRow("gif", "https://media.klipy.com/a.gif#norfold-media=gif")];
  await open();
  const img = document.querySelector("img.fb-chat-klipy") as HTMLImageElement;
  expect(img.getAttribute("data-media-kind")).toBe("gif");
  expect(img.getAttribute("alt")).toBe("GIF");
  expect(screen.getByText("GIF").className).toBe("fb-chat-expressive-kind");
  // A bare Klipy row is an image row too: its receipt (the kind label here) is
  // a direct block of the bubble, never inside a text paragraph.
  const bubble = document.querySelector('[data-chat-message="gif"] .fb-chat-message')!;
  expect(bubble.querySelector(".fb-chat-message-text")).toBeNull();
  expect(Array.from(bubble.children).some((child) => child.classList.contains("fb-chat-message-status"))).toBe(true);
  expect(screen.queryByText(/norfold-media/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Options for received message" }));
  await screen.findByRole("menu", { name: "Message actions" });
  expect(screen.queryByRole("menuitem", { name: "Copy text" })).toBeNull();
});

it("shows an honest fallback for a Klipy body that predates the marker", async () => {
  m.messages = [klipyRow("legacy", "https://media.klipy.com/legacy.gif")];
  await open();
  const img = document.querySelector("img.fb-chat-klipy") as HTMLImageElement;
  expect(img.getAttribute("data-media-kind")).toBe("unknown");
  expect(img.getAttribute("alt")).toBe("Sticker or GIF");
  expect(screen.getByText("Sticker/GIF").className).toBe("fb-chat-expressive-kind");
});

it("clears the kind label when a Klipy row is unsent", async () => {
  m.messages = [klipyRow("gone", "https://media.klipy.com/s.webp#norfold-media=sticker", { unsentAt: 5 })];
  await open();
  expect(screen.getByText("Message unsent")).toBeTruthy();
  expect(document.querySelector(".fb-chat-expressive-kind")).toBeNull();
  expect(document.querySelector("img.fb-chat-klipy")).toBeNull();
});

it("keeps a quoted Klipy row and its summary free of the encoded kind", async () => {
  m.messages = [
    klipyRow("orig", "Original"),
    klipyRow("answer", "https://media.klipy.com/a.gif#norfold-media=gif",
      { replyToId: "orig", createdAt: 9_000, server: { eventId: "event-answer", sequence: 2 } }),
  ];
  await open();
  const row = document.querySelector('[data-chat-message="answer"]')!;
  // The quote names the quoted row exactly; the marker never reaches a reader.
  expect(row.querySelector(".fb-chat-quote-preview")?.textContent).toBe("Original");
  const img = row.querySelector("img.fb-chat-klipy") as HTMLImageElement;
  expect(img.getAttribute("src")).toBe("https://media.klipy.com/a.gif");
  expect(img.getAttribute("data-media-kind")).toBe("gif");
  expect(row.textContent).not.toContain("norfold-media");
  // A replied GIF keeps its quoted header, so it is still an image row and never
  // renders through ChatMessageText: there is no paragraph for the receipt to
  // ride, so the mark must stay in normal flow below the image (time + kind).
  expect(row.querySelector(".fb-chat-message-text")).toBeNull();
  const status = row.querySelector(".fb-chat-message-status")!;
  expect(status).toBeTruthy();
  expect(status.closest(".fb-chat-message-text")).toBeNull();
  expect(status.querySelector(".fb-chat-expressive-kind")?.textContent).toBe("GIF");
  expect(status.querySelector(".fb-chat-time")).toBeTruthy();
  expect(img.nextElementSibling).toBe(status);
});

it("keeps a Klipy row out of a photo album and leaves photo timestamps alone", async () => {
  const run = photoRun(4);
  m.messages = [...run.messages, klipyRow("sticker", "https://media.klipy.com/s.webp#norfold-media=sticker",
    { authorId: "account", recipientId: "peer", createdAt: 9_000, server: { eventId: "event-sticker", sequence: 9 } })];
  m.media = run.media;
  m.read.mockResolvedValue(new Uint8Array([1]).buffer);
  await open();
  // Four photos are a real album, and the expressive row
  // is not media, so it stays outside the album untouched.
  const album = screen.getByRole("listitem", { name: "4 photos" });
  expect(album.textContent).not.toContain("norfold-media");
  expect(album.querySelector(".fb-chat-expressive-kind")).toBeNull();
  const row = document.querySelector('[data-chat-message="sticker"]')!;
  expect(row.closest("li.fb-chat-run")).toBeNull();
  expect(row.querySelector('img.fb-chat-klipy[data-media-kind="sticker"]')).toBeTruthy();
  expect(row.querySelector(".fb-chat-expressive-kind")?.textContent).toBe("Sticker");
});

it("summarizes a tagged Klipy row by kind and keeps the pre-marker fallback", () => {
  const base = { id: "q", conversationId: "chat", authorId: "peer", recipientId: "account",
    messageType: "TEXT" as const, server: { eventId: "e", sequence: 1 } };
  expect(replyPreview({ ...base, body: "https://media.klipy.com/s.webp#norfold-media=sticker" })).toBe("Sticker");
  expect(replyPreview({ ...base, body: "https://media.klipy.com/a.gif#norfold-media=gif" })).toBe("GIF");
  // History predates the marker, so the quoted summary says both instead of
  // guessing a kind from the URL's extension.
  expect(replyPreview({ ...base, body: "https://media.klipy.com/a.gif" })).toBe("Sticker/GIF");
});

function projection(over: Partial<ConversationProjection> = {}): ConversationProjection {
  return { conversationId: "chat", peerId: "peer", mode: "CONNECTED", request: "NONE",
    requestEpoch: null, ownHidden: false, ownDeclined: false, ownBlocked: false,
    ownMuted: false, pinnedMessageIds: [], revision: 1, ...over };
}
function optionsSheet() {
  fireEvent.click(screen.getByRole("button", { name: "Conversation options" }));
  return screen.getByRole("dialog", { name: "Conversation info" });
}
function chatHeader(): HTMLElement {
  return document.querySelector(".fb-chat-header") as HTMLElement;
}

it("separates an absent presentation field from an explicit authority clear", () => {
  const cached = projection({ ownMuted: undefined });
  const current = projection({ ownHidden: true });
  const display = projection();
  // A fixture or older snapshot without the field keeps the previous
  // current-then-cached behaviour instead of inventing a third rule.
  expect(presentationProjection({ accountId: "account", currentProjections: null }, "account", "chat", cached)).toBe(cached);
  expect(presentationProjection({ accountId: "account", currentProjections: { chat: current } }, "account", "chat", cached)).toBe(current);
  // A published set answers for its own signed-in account only.
  const displayProjections = { chat: display };
  expect(presentationProjection({ accountId: "account", currentProjections: null, displayProjections }, "account", "chat", cached)).toBe(display);
  expect(presentationProjection({ accountId: "other", currentProjections: null, displayProjections }, "account", "chat", cached)).toBeNull();
  // A live accepted set outranks the bridged view instead of showing the older
  // relationship for one more frame.
  expect(presentationProjection({ accountId: "account", currentProjections: { chat: current }, displayProjections }, "account", "chat", cached)).toBe(current);
  // An explicit clear is not a cache miss: a revoked authority never falls back
  // to a stale CONNECTED projection, and an accepted set only answers for the
  // conversations it actually carries.
  expect(presentationProjection({ accountId: "account", currentProjections: null, displayProjections: null }, "account", "chat", cached)).toBeNull();
  expect(presentationProjection({ accountId: "account", currentProjections: null, displayProjections: {} }, "account", "chat", cached)).toBeNull();
  // A conversation summary's cached projection is nullable, so the helper must
  // accept that shape: no cache and no accepted set still show nothing.
  expect(presentationProjection({ accountId: "account", currentProjections: null }, "account", "chat", null)).toBeNull();
  expect(presentationProjection({ accountId: "account", currentProjections: null, displayProjections: null }, "account", "chat", null)).toBeNull();
});

it("keeps chat actions usable while a routine refresh holds its rows", async () => {
  m.view.ownMuted = true;
  // A routine pass republishes the same facts under a new identity; it never
  // blanks the rows or turns their actions into waiting placeholders.
  m.chat.currentProjections = { chat: { ...m.view } };
  m.chat.displayProjections = { chat: m.view };
  await open();
  // The header keeps naming the last accepted relationship instead of flicking
  // to "Saved chat" for one pass.
  expect(within(chatHeader()).getByText("Friends")).toBeTruthy();
  const sheet = optionsSheet();
  // Every management row stays actionable while the pass is in flight.
  const share = within(sheet).getByRole("button", { name: "Share location" });
  const archive = within(sheet).getByRole("button", { name: "Archive" });
  const mute = within(sheet).getByRole("switch", { name: "Mute notifications" });
  expect(share).toHaveProperty("disabled", false);
  expect(archive).toHaveProperty("disabled", false);
  expect(within(sheet).getByRole("button", { name: "Unfriend" })).toHaveProperty("disabled", false);
  expect(mute.getAttribute("aria-checked")).toBe("true");
  expect(mute).toHaveProperty("disabled", false);
  fireEvent.click(mute);
  expect(m.mute).toHaveBeenCalledExactlyOnceWith("account", "chat", false);
});

it("keeps the location composer open across a routine thread reconciliation", async () => {
  // The thread read has not reconciled yet, but the relationship is known.
  m.chat.threadSync = { conversationId: "chat", mode: "checking", missing: null };
  const rendered = await open();
  const sheet = optionsSheet();
  const share = within(sheet).getByRole("button", { name: "Share location" });
  expect(share).toHaveProperty("disabled", false);
  fireEvent.click(share);
  await screen.findByRole("dialog", { name: "Share a location" });
  // The pass finishing is not a reset: the composer the reader opened stays.
  m.chat.threadSync = { conversationId: "chat", mode: "ready", missing: 0 };
  rendered.rerender(thread());
  expect(screen.getByRole("dialog", { name: "Share a location" })).toBeTruthy();
});

it("does not revive a cached CONNECTED row after an explicit clear and follows a fresh set", async () => {
  const rendered = await open();
  m.chat.currentProjections = null as never;
  m.chat.displayProjections = null;
  rendered.rerender(thread());
  expect(within(chatHeader()).getByText("Saved chat")).toBeTruthy();
  optionsSheet();
  // Nothing is known about the relationship, so no relationship row claims one.
  expect(screen.queryByRole("button", { name: "Share location" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Unfriend" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Hide request" })).toBeNull();
  // A restored, genuinely non-connected set relabels the same rows.
  m.chat.displayProjections = { chat: projection({ mode: "REQUEST", request: "INCOMING", requestEpoch: "epoch" }) };
  rendered.rerender(thread());
  await waitFor(() => expect(within(chatHeader()).getByText("Message request")).toBeTruthy());
  expect(screen.getByRole("button", { name: "Hide request" })).toBeTruthy();
});

it("keeps the request badge from the published presentation during a routine refresh", async () => {
  vi.stubGlobal("innerWidth", 400);
  const incoming = projection({ mode: "REQUEST", request: "INCOMING", requestEpoch: "epoch" });
  m.chat.currentProjections = null as never;
  m.chat.displayProjections = { chat: incoming };
  m.chat.conversations = [{ conversationId: "chat", peerId: "peer", cachedProjection: incoming,
    lastMessage: null, lastSequence: 0, unreadCount: 0, pendingCount: 0, updatedAt: 0, projectionObservedAt: null }] as never;
  const list = () => <MemoryRouter initialEntries={["/connections"]}><Routes>
    <Route path="/connections" element={<Connections />} /></Routes></MemoryRouter>;
  const rendered = render(list());
  expect(await screen.findByRole("button", { name: "Requests, 1" })).toBeTruthy();
  // An explicit clear drops the badge to zero rather than reviving the cached
  // incoming request.
  m.chat.displayProjections = null;
  rendered.rerender(list());
  await waitFor(() => expect(screen.getByRole("button", { name: "Requests, 0" })).toBeTruthy());
});

/** One conversation-list row for the privacy-classification tests: the cached
 *  projection carries the durable local hide/dismiss flags, and an optional
 *  body stands in for the last message so the row can be found in the list. */
function listRow(conversationId: string, over: Partial<ConversationProjection> = {}, body?: string) {
  const cachedProjection = projection({ conversationId, peerId: `${conversationId}-peer`, ...over });
  return { conversationId, peerId: `${conversationId}-peer`, cachedProjection,
    lastMessage: body === undefined ? null : { body, conversationId, authorId: `${conversationId}-peer`, recipientId: "account" },
    lastSequence: 0, unreadCount: 0, pendingCount: 0, updatedAt: 0, projectionObservedAt: 0 };
}
function connectionsList() {
  return <MemoryRouter initialEntries={["/connections"]}><Routes>
    <Route path="/connections" element={<Connections />} /></Routes></MemoryRouter>;
}

it("keeps locally archived and dismissed chats out of All when presentation is cleared", async () => {
  vi.stubGlobal("innerWidth", 400);
  m.chat.currentProjections = null as never;
  m.chat.displayProjections = null;
  m.chat.conversations = [
    listRow("hidden", { ownHidden: true }, "Hidden body"),
    listRow("declined", { ownDeclined: true }, "Declined body"),
    listRow("plain", {}, "Plain body"),
  ] as never;
  render(connectionsList());
  // All is the clean inbox even while no relationship is known: only the local
  // hide/dismiss flags classify the row, so nothing reappears.
  expect(await screen.findByText("Plain body")).toBeTruthy();
  expect(screen.queryByText("Hidden body")).toBeNull();
  expect(screen.queryByText("Declined body")).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Archived" }));
  expect(await screen.findByText("Hidden body")).toBeTruthy();
  expect(screen.getByText("Declined body")).toBeTruthy();
  expect(screen.queryByText("Plain body")).toBeNull();
});

it("names an unknown locally hidden row instead of claiming a relationship", async () => {
  vi.stubGlobal("innerWidth", 400);
  m.chat.currentProjections = null as never;
  m.chat.displayProjections = null;
  m.chat.conversations = [listRow("localized", { ownHidden: true })] as never;
  render(connectionsList());
  // All hides it. The app bar's shared magnifier is the list's only search
  // entry, so a hidden chat is reached through Archived, labelled for what is
  // actually known.
  expect(screen.queryByText("Hidden conversation")).toBeNull();
  expect(document.querySelector(".fb-chat-list")?.parentElement?.querySelector("[data-search-field]")).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Archived" }));
  expect(await screen.findByRole("link", { name: "Open conversation with Rowan Lee" })).toBeTruthy();
  expect(screen.getByText("Hidden conversation")).toBeTruthy();
  // The cached relationship is never repainted as a label.
  expect(screen.queryByText("Friends")).toBeNull();
  expect(screen.queryByText("Message request")).toBeNull();
  expect(screen.queryByText("Request sent")).toBeNull();
});

it("does not derive the Requests tab from a cached relationship when presentation is cleared", async () => {
  vi.stubGlobal("innerWidth", 400);
  m.chat.currentProjections = null as never;
  m.chat.displayProjections = null;
  m.chat.conversations = [listRow("cached-request", { mode: "REQUEST", request: "INCOMING", requestEpoch: "epoch" }, "Request body")] as never;
  render(connectionsList());
  // The row is a conversation with an unknown relationship, not a request.
  expect(await screen.findByText("Request body")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Requests, 0" }));
  expect(await screen.findByText("No requests yet")).toBeTruthy();
  expect(screen.queryByText("Request body")).toBeNull();
});

it("lets a fresh accepted unhide override the durable hidden flag", async () => {
  vi.stubGlobal("innerWidth", 400);
  m.chat.currentProjections = null as never;
  m.chat.displayProjections = { chat: projection({ ownHidden: false }) };
  m.chat.conversations = [listRow("chat", { ownHidden: true })] as never;
  render(connectionsList());
  // The fresh accepted view answers first: the row is a friend again, not a
  // hidden conversation, and it leaves the local archived bucket.
  expect(await screen.findByText("Friends")).toBeTruthy();
  expect(screen.queryByText("Hidden conversation")).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Archived" }));
  expect(await screen.findByText("No archived conversations")).toBeTruthy();
});

it("does not paint another account's cached privacy flags", async () => {
  vi.stubGlobal("innerWidth", 400);
  m.chat.accountId = "other";
  m.chat.currentProjections = null as never;
  m.chat.displayProjections = null;
  m.chat.conversations = [listRow("foreign", { ownHidden: true, ownDeclined: true })] as never;
  render(connectionsList());
  // The cached flags belong to another viewer, so they cannot hide this row.
  expect(await screen.findByText("Conversation")).toBeTruthy();
  expect(screen.queryByText("Hidden conversation")).toBeNull();
  expect(screen.queryByText("Dismissed")).toBeNull();
});
