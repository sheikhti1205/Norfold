// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  isNative: true,
  platform: "android" as string,
  pluginAvailable: true,
  handlers: [] as Array<(event: string, session: { user: { id: string } } | null) => void>,
  registerPlugin: vi.fn(),
  getSupabase: vi.fn(),
  getSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  unsubscribe: vi.fn(),
  signed: vi.fn(),
  download: vi.fn(),
  createObjectURL: vi.fn(() => "blob:media"),
  revokeObjectURL: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => m.isNative,
    getPlatform: () => m.platform,
    isPluginAvailable: () => m.pluginAvailable,
  },
  registerPlugin: (name: string) => m.registerPlugin(name),
}));

vi.mock("../services/supabaseClient", () => ({
  getSupabase: (...args: unknown[]) => m.getSupabase(...args),
  getSupabaseBackendUrl: () => "https://project.supabase.co",
}));

vi.mock("../services/messaging/files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/messaging/files")>()),
  signedChatFileUrl: m.signed,
  downloadChatFile: m.download,
}));

import { ChatFile } from "./ChatFile";
import { VideoPlayerProvider } from "./media/VideoPlayerProvider";
import type { ChatFileMeta } from "../services/messaging/files";

const SIGN_KEY = "files/11111111-1111-4111-8111-111111111111/"
  + "22222222-2222-4222-8222-222222222222/"
  + "33333333-3333-4333-8333-333333333333-clip.mp4";
const SIGNED_URL = "https://project.supabase.co/storage/v1/object/sign/"
  + "norfold-chat-files/files/11111111-1111-4111-8111-111111111111/"
  + "22222222-2222-4222-8222-222222222222/"
  + "33333333-3333-4333-8333-333333333333-clip.mp4?token=scoped";

const image: ChatFileMeta = {
  key: SIGN_KEY, name: "sticker.gif", mime: "image/gif", byteSize: 4096, kind: "document",
};
const audio: ChatFileMeta = {
  key: SIGN_KEY, name: "voice.m4a", mime: "audio/mp4", byteSize: 512_000, kind: "audio",
};
const video: ChatFileMeta = {
  key: SIGN_KEY, name: "clip.mp4", mime: "video/mp4", byteSize: 2_400_000, kind: "video",
};

const bridge = {
  saveToDownloads: vi.fn(),
  openDocument: vi.fn(),
  cancelExport: vi.fn(),
};

const media = { paused: true };
let anchorClicks = 0;

function session(id: string) {
  return { data: { session: { user: { id } } }, error: null };
}

function android(): void {
  m.isNative = true;
  m.platform = "android";
  m.pluginAvailable = true;
  m.registerPlugin.mockReturnValue(bridge);
}

function web(): void {
  m.isNative = false;
  m.platform = "web";
}

beforeEach(() => {
  m.handlers.length = 0;
  m.onAuthStateChange.mockReset();
  m.onAuthStateChange.mockImplementation((callback: typeof m.handlers[number]) => {
    m.handlers.push(callback);
    return { data: { subscription: { unsubscribe: m.unsubscribe } } };
  });
  android();
  m.registerPlugin.mockReset();
  m.registerPlugin.mockReturnValue(bridge);
  m.getSupabase.mockReset();
  m.getSupabase.mockReturnValue({
    auth: { getSession: m.getSession, onAuthStateChange: m.onAuthStateChange },
  });
  m.getSession.mockReset();
  m.getSession.mockResolvedValue(session("account-a"));
  m.unsubscribe.mockReset();
  m.signed.mockReset();
  m.signed.mockResolvedValue(SIGNED_URL);
  m.download.mockReset();
  m.download.mockResolvedValue(new Blob(["x"], { type: "video/mp4" }));
  m.createObjectURL.mockClear();
  m.revokeObjectURL.mockReset();
  bridge.saveToDownloads.mockReset();
  bridge.openDocument.mockReset();
  bridge.cancelExport.mockReset();
  bridge.cancelExport.mockResolvedValue({ cancelled: true });
  bridge.saveToDownloads.mockResolvedValue({ saved: true });
  anchorClicks = 0;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => { anchorClicks += 1; });
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: m.createObjectURL, revokeObjectURL: m.revokeObjectURL,
  }));
  media.paused = true;
  Object.defineProperty(HTMLMediaElement.prototype, "play", {
    configurable: true,
    value: vi.fn(function (this: HTMLMediaElement) {
      media.paused = false;
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    }),
  });
  Object.defineProperty(HTMLMediaElement.prototype, "pause", {
    configurable: true,
    value: vi.fn(function (this: HTMLMediaElement) {
      media.paused = true;
      this.dispatchEvent(new Event("pause"));
    }),
  });
  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    configurable: true,
    get: () => media.paused,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function button(name: string): HTMLButtonElement {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}

describe("native media saves through the bridge", () => {
  it.each([image, audio] as const)("saves $name without fetching the blob or using an anchor", async (meta) => {
    m.download.mockRejectedValue(new Error("the save must not fetch"));
    render(<ChatFile meta={meta} />);

    fireEvent.click(button(`Download ${meta.name}`));
    await waitFor(() => expect(bridge.saveToDownloads).toHaveBeenCalledTimes(1));

    const request = bridge.saveToDownloads.mock.calls[0]![0] as {
      url: string; name: string; mime: string; byteSize: number;
    };
    expect(request).toMatchObject({
      url: SIGNED_URL, name: meta.name, mime: meta.mime, byteSize: meta.byteSize,
    });
    // The bridge streams the signed URL: no blob, no object URL, no anchor.
    expect(m.download).not.toHaveBeenCalled();
    expect(m.createObjectURL).not.toHaveBeenCalled();
    expect(anchorClicks).toBe(0);
    expect(await screen.findByText("Saved to Downloads.")).toBeTruthy();
  });

  it("saves a video row without opening the player", async () => {
    m.download.mockRejectedValue(new Error("the save must not fetch"));
    render(<VideoPlayerProvider><ChatFile meta={video} /></VideoPlayerProvider>);

    fireEvent.click(button("Download clip.mp4"));
    await waitFor(() => expect(bridge.saveToDownloads).toHaveBeenCalledTimes(1));

    expect(bridge.saveToDownloads.mock.calls[0]![0]).toMatchObject({
      name: "clip.mp4", mime: "video/mp4", byteSize: video.byteSize,
    });
    expect(m.download).not.toHaveBeenCalled();
    expect(m.createObjectURL).not.toHaveBeenCalled();
    expect(anchorClicks).toBe(0);
    expect(document.querySelector("video")).toBeNull();
  });

  it("saves from the album tile through the bridge", async () => {
    m.download.mockRejectedValue(new Error("the save must not fetch"));
    render(<VideoPlayerProvider><ChatFile meta={video} tile /></VideoPlayerProvider>);

    fireEvent.click(button("Download clip.mp4"));
    await waitFor(() => expect(bridge.saveToDownloads).toHaveBeenCalledTimes(1));

    expect(bridge.saveToDownloads.mock.calls[0]![0]).toMatchObject({
      name: "clip.mp4", mime: "video/mp4", byteSize: video.byteSize,
    });
    expect(m.download).not.toHaveBeenCalled();
    expect(document.querySelector("video")).toBeNull();
  });

  it("saves from the expanded player through the row's bridge save", async () => {
    render(<VideoPlayerProvider><ChatFile meta={video} /></VideoPlayerProvider>);

    fireEvent.click(button("Play clip.mp4"));
    await waitFor(() => expect(m.download).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole("button", { name: "Expand video" }));
    const dialog = await screen.findByRole("dialog", { name: "Video: clip.mp4" });
    const createdForPlayback = m.createObjectURL.mock.calls.length;

    fireEvent.click(within(dialog).getByRole("button", { name: "Download clip.mp4" }));
    await waitFor(() => expect(bridge.saveToDownloads).toHaveBeenCalledTimes(1));

    expect(bridge.saveToDownloads.mock.calls[0]![0]).toMatchObject({
      name: "clip.mp4", mime: "video/mp4", byteSize: video.byteSize,
    });
    expect(anchorClicks).toBe(0);
    // The one object URL is the playback blob; the save made no second copy.
    expect(m.createObjectURL.mock.calls.length).toBe(createdForPlayback);
    expect(await within(dialog).findByText("Saved to Downloads.")).toBeTruthy();
  });

  it("shows the fixed storage copy when the native save refuses", async () => {
    bridge.saveToDownloads.mockRejectedValue({ code: "INSUFFICIENT_STORAGE", message: "full /data/x" });
    render(<ChatFile meta={audio} />);

    fireEvent.click(button("Download voice.m4a"));
    expect(await screen.findByText("There isn't enough free space to save that file.")).toBeTruthy();
    expect(screen.queryByText(/^Saved/)).toBeNull();
    expect(screen.queryAllByText(/\/data\/x/)).toHaveLength(0);
  });

  it("calls the bridge once for two rapid presses", async () => {
    let finish!: (value: { saved: boolean }) => void;
    bridge.saveToDownloads.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<ChatFile meta={audio} />);

    const save = button("Download voice.m4a");
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(bridge.saveToDownloads).toHaveBeenCalledTimes(1));
    expect(save.disabled).toBe(true);

    await act(async () => { finish({ saved: true }); });
    await waitFor(() => expect(save.disabled).toBe(false));
    expect(bridge.saveToDownloads).toHaveBeenCalledTimes(1);
  });
});

describe("web media saves keep the anchor", () => {
  it("downloads an image with the browser anchor and never the bridge", async () => {
    web();
    m.download.mockResolvedValue(new Blob(["GIF89a"], { type: "image/gif" }));
    render(<ChatFile meta={{ ...image, byteSize: 6 }} />);

    fireEvent.click(button("Download sticker.gif"));
    await waitFor(() => expect(anchorClicks).toBe(1));

    expect(bridge.saveToDownloads).not.toHaveBeenCalled();
    expect(m.signed).not.toHaveBeenCalled();
    // The preview's one object URL is reused; no second copy for the save.
    expect(m.download).toHaveBeenCalledTimes(1);
    expect(m.createObjectURL).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Download started.")).toBeTruthy();
  });
});
