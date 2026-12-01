// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  isNative: false,
  platform: "web" as string,
  pluginAvailable: true,
  handlers: [] as Array<(event: string, session: { user: { id: string } } | null) => void>,
  registerPlugin: vi.fn(),
  getSupabase: vi.fn(),
  getSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  unsubscribe: vi.fn(),
  signed: vi.fn(),
  download: vi.fn(),
  createObjectURL: vi.fn(),
  revokeObjectURL: vi.fn(),
  signPhoto: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => m.isNative,
    getPlatform: () => m.platform,
    isPluginAvailable: () => m.pluginAvailable,
  },
  registerPlugin: (name: string) => m.registerPlugin(name),
}));

vi.mock("./supabaseClient", () => ({
  getSupabase: (...args: unknown[]) => m.getSupabase(...args),
  getSupabaseBackendUrl: () => "https://project.supabase.co",
}));

vi.mock("./messaging/files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./messaging/files")>()),
  signedChatFileUrl: m.signed,
  downloadChatFile: m.download,
}));

import {
  ChatFileExportError,
  saveChatFile,
  saveChatMedia,
  saveChatPhoto,
  viewChatFile,
  type ChatPhotoAttachment,
} from "./chatFileExport";
import { isSignableChatFileKey, type ChatFileMeta } from "./messaging/files";

const SIGN_KEY = "files/11111111-1111-4111-8111-111111111111/"
  + "22222222-2222-4222-8222-222222222222/"
  + "33333333-3333-4333-8333-333333333333-report.pdf";
const SIGNED_URL = "https://project.supabase.co/storage/v1/object/sign/"
  + "norfold-chat-files/files/11111111-1111-4111-8111-111111111111/"
  + "22222222-2222-4222-8222-222222222222/"
  + "33333333-3333-4333-8333-333333333333-report.pdf?token=scoped";
const PDF_BYTES = "%PDF-1.7";
const TEXT_BYTES = "a,b\n1,2";

const PHOTO_ID = "44444444-4444-4444-8444-444444444444";
const PHOTO_NAME = `norfold-photo-${PHOTO_ID}.jpg`;
const PHOTO_SIZE = 2_048;
const photoAttachment: ChatPhotoAttachment = {
  id: PHOTO_ID,
  mime: "image/jpeg",
  byteSize: PHOTO_SIZE,
};

function photoBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) bytes[index] = index % 251;
  return bytes;
}
const PHOTO_BYTES = photoBytes(PHOTO_SIZE);

const pdfMeta: ChatFileMeta = {
  key: SIGN_KEY,
  name: "report.pdf",
  mime: "application/pdf",
  byteSize: PDF_BYTES.length,
  kind: "pdf",
};
const textMeta: ChatFileMeta = {
  key: SIGN_KEY,
  name: "rows.csv",
  mime: "text/csv",
  byteSize: TEXT_BYTES.length,
  kind: "document",
};
const imageMeta: ChatFileMeta = {
  key: SIGN_KEY,
  name: "sticker.gif",
  mime: "image/gif",
  byteSize: 32,
  kind: "document",
};
const audioMeta: ChatFileMeta = {
  key: SIGN_KEY,
  name: "voice.m4a",
  mime: "audio/mp4",
  byteSize: 512,
  kind: "audio",
};
const videoMeta: ChatFileMeta = {
  key: SIGN_KEY,
  name: "clip.mp4",
  mime: "video/mp4",
  byteSize: 2_400_000,
  kind: "video",
};

const bridge = {
  saveToDownloads: vi.fn(),
  openDocument: vi.fn(),
  cancelExport: vi.fn(),
  beginPhotoSave: vi.fn(),
  appendPhotoChunk: vi.fn(),
  finishPhotoSave: vi.fn(),
  cancelPhotoSave: vi.fn(),
};

const openMock = vi.fn();
let clicked: HTMLAnchorElement | null = null;

function session(id: string | null) {
  return { data: { session: id ? { user: { id } } : null }, error: null };
}

function blobOf(text: string, type = "application/octet-stream"): Blob {
  return new Blob([text], { type });
}

function viewerStub() {
  return {
    closed: false,
    opener: {} as unknown,
    location: { href: "about:blank" },
    close: vi.fn(),
  };
}

async function flush(times = 12): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

function fireAuth(event: string, id: string | null): void {
  const next = id === null ? null : { user: { id } };
  for (const handler of [...m.handlers]) handler(event, next);
}

beforeEach(() => {
  m.handlers.length = 0;
  m.onAuthStateChange.mockReset();
  m.onAuthStateChange.mockImplementation((callback: typeof m.handlers[number]) => {
    m.handlers.push(callback);
    return { data: { subscription: { unsubscribe: m.unsubscribe } } };
  });
  m.isNative = false;
  m.platform = "web";
  m.pluginAvailable = true;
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
  m.createObjectURL.mockReset();
  m.createObjectURL.mockReturnValue("blob:download");
  m.revokeObjectURL.mockReset();
  m.signPhoto.mockReset();
  bridge.saveToDownloads.mockReset();
  bridge.openDocument.mockReset();
  bridge.cancelExport.mockReset();
  bridge.cancelExport.mockResolvedValue({ cancelled: true });
  bridge.beginPhotoSave.mockReset();
  bridge.appendPhotoChunk.mockReset();
  bridge.finishPhotoSave.mockReset();
  bridge.cancelPhotoSave.mockReset();
  bridge.cancelPhotoSave.mockResolvedValue({ cancelled: true });
  openMock.mockReset();
  openMock.mockReturnValue(viewerStub());
  Object.defineProperty(window, "open", { configurable: true, writable: true, value: openMock });
  clicked = null;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {
    // The anchor is mounted only for the click, so capture it from the DOM the
    // way a browser would hand it the event.
    clicked = document.querySelector<HTMLAnchorElement>("a[download]");
  });
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: m.createObjectURL,
    revokeObjectURL: m.revokeObjectURL,
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("side-effect free import", () => {
  it("does not touch auth, the SDK, the native plugin or a window until an action", () => {
    expect(m.getSupabase).not.toHaveBeenCalled();
    expect(m.getSession).not.toHaveBeenCalled();
    expect(m.onAuthStateChange).not.toHaveBeenCalled();
    expect(m.registerPlugin).not.toHaveBeenCalled();
    expect(openMock).not.toHaveBeenCalled();
  });
});

describe("web save", () => {
  it("copies the exact bytes to a browser download and never claims Saved", async () => {
    m.download.mockResolvedValue(blobOf(PDF_BYTES, "application/pdf"));

    await expect(saveChatFile(pdfMeta)).resolves.toEqual({ status: "download-started" });

    expect(m.download).toHaveBeenCalledExactlyOnceWith(SIGN_KEY);
    expect(m.signed).not.toHaveBeenCalled();
    expect(openMock).not.toHaveBeenCalled();
    expect(clicked).not.toBeNull();
    expect(clicked!.download).toBe("report.pdf");
    expect(clicked!.href).toBe("blob:download");
    expect(clicked!.rel).toContain("noopener");
    const typed = m.createObjectURL.mock.calls[0]![0] as Blob;
    expect(typed.type).toBe("application/pdf");
    expect(typed.size).toBe(PDF_BYTES.length);
    expect(m.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("uses the neutral .download name and octet-stream for a refused extension", async () => {
    const meta: ChatFileMeta = {
      ...pdfMeta,
      name: "invoice.html",
      mime: "text/html",
      byteSize: PDF_BYTES.length,
      kind: "document",
    };
    m.download.mockResolvedValue(blobOf(PDF_BYTES, "text/html"));

    await expect(saveChatFile(meta)).resolves.toEqual({ status: "download-started" });
    expect(clicked!.download).toBe("invoice.download");
    expect((m.createObjectURL.mock.calls[0]![0] as Blob).type).toBe("application/octet-stream");
  });

  it("refuses a size that does not match the authorized metadata", async () => {
    m.download.mockResolvedValue(blobOf(PDF_BYTES));
    await expect(saveChatFile({ ...pdfMeta, byteSize: PDF_BYTES.length + 1 }))
      .rejects.toMatchObject({ code: "SIZE_MISMATCH" });
    expect(m.createObjectURL).not.toHaveBeenCalled();
    expect(clicked).toBeNull();
  });

  it("refuses a meta size above the 20 MB transport ceiling before downloading", async () => {
    await expect(saveChatFile({ ...pdfMeta, byteSize: 20 * 1024 * 1024 + 1 }))
      .rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(m.download).not.toHaveBeenCalled();
  });

  it("fails closed with PERMISSION_DENIED when the canonical session is absent", async () => {
    m.getSession.mockResolvedValue(session(null));
    await expect(saveChatFile(pdfMeta)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      message: "You don't have access to this file.",
    });
    expect(m.download).not.toHaveBeenCalled();
  });

  it("drops a download that completes after sign-out and never clicks a late anchor", async () => {
    let finish!: (blob: Blob) => void;
    m.download.mockImplementation(() => new Promise<Blob>((resolve) => { finish = resolve; }));
    const pending = saveChatFile(pdfMeta);
    await flush();
    expect(m.download).toHaveBeenCalledTimes(1);

    fireAuth("SIGNED_OUT", null);
    finish(blobOf(PDF_BYTES));

    await expect(pending).resolves.toEqual({ status: "cancelled" });
    expect(clicked).toBeNull();
    expect(m.createObjectURL).not.toHaveBeenCalled();
  });

  it("fences an A -> B -> A account change during the download", async () => {
    let finish!: (blob: Blob) => void;
    m.download.mockImplementation(() => new Promise<Blob>((resolve) => { finish = resolve; }));
    const pending = saveChatFile(pdfMeta);
    await flush();

    fireAuth("SIGNED_IN", "account-b");
    fireAuth("SIGNED_IN", "account-a");
    finish(blobOf(PDF_BYTES));

    await expect(pending).resolves.toEqual({ status: "cancelled" });
    expect(clicked).toBeNull();
  });

  it("fences an account change discovered by the post-download session read", async () => {
    m.download.mockResolvedValue(blobOf(PDF_BYTES));
    m.getSession
      .mockResolvedValueOnce(session("account-a"))
      .mockResolvedValueOnce(session("account-b"));

    await expect(saveChatFile(pdfMeta)).resolves.toEqual({ status: "cancelled" });
    expect(clicked).toBeNull();
    expect(m.createObjectURL).not.toHaveBeenCalled();
  });

  it("revokes the download object URL after the bounded 60-second window", async () => {
    vi.useFakeTimers();
    m.download.mockResolvedValue(blobOf(PDF_BYTES));

    await saveChatFile(pdfMeta);
    expect(m.revokeObjectURL).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.revokeObjectURL).toHaveBeenCalledWith("blob:download");
  });
});

describe("web view", () => {
  it("opens a PDF only after its %PDF- prefix is verified", async () => {
    const viewer = viewerStub();
    openMock.mockReturnValue(viewer as unknown as Window);
    m.createObjectURL.mockReturnValue("blob:view");
    m.download.mockResolvedValue(blobOf(PDF_BYTES, "application/pdf"));

    await expect(viewChatFile(pdfMeta)).resolves.toEqual({ status: "opened" });

    expect(openMock).toHaveBeenCalledExactlyOnceWith("about:blank", "_blank");
    expect(viewer.opener).toBeNull();
    expect(viewer.location.href).toBe("blob:view");
    expect(clicked).toBeNull();
    expect(m.signed).not.toHaveBeenCalled();
    expect((m.createObjectURL.mock.calls[0]![0] as Blob).type).toBe("application/pdf");
  });

  it("refuses bytes relabelled as PDF instead of opening them", async () => {
    const viewer = viewerStub();
    openMock.mockReturnValue(viewer as unknown as Window);
    // This hostile blob has the declared size, so the magic check, not the size guard, rejects it.
    m.download.mockResolvedValue(blobOf("<html><!", "application/pdf"));

    await expect(viewChatFile(pdfMeta)).rejects.toMatchObject({
      code: "UNSUPPORTED_VIEW",
      message: "Your browser can’t view this file. Save it and open it with a compatible app.",
    });
    expect(viewer.close).toHaveBeenCalled();
    expect(m.createObjectURL).not.toHaveBeenCalled();
  });

  it("forces text-like documents to plain UTF-8 text", async () => {
    const viewer = viewerStub();
    openMock.mockReturnValue(viewer as unknown as Window);
    m.createObjectURL.mockReturnValue("blob:view");
    m.download.mockResolvedValue(blobOf(TEXT_BYTES, "text/csv"));

    await expect(viewChatFile(textMeta)).resolves.toEqual({ status: "opened" });
    const typed = m.createObjectURL.mock.calls[0]![0] as Blob;
    expect(typed.type).toBe("text/plain;charset=utf-8");
    expect(typed.size).toBe(TEXT_BYTES.length);
    expect(viewer.location.href).toBe("blob:view");
  });

  it.each([
    ["page.html", "text/html"],
    ["icon.svg", "image/svg+xml"],
    ["script.js", "text/javascript"],
  ])("never gives %s a live viewer type", async (name, mime) => {
    const meta: ChatFileMeta = { ...pdfMeta, name, mime, kind: "document" };
    await expect(viewChatFile(meta)).rejects.toMatchObject({ code: "UNSUPPORTED_VIEW" });
    expect(openMock).not.toHaveBeenCalled();
    expect(m.download).not.toHaveBeenCalled();
  });

  it("reports a blocked viewer tab honestly without downloading", async () => {
    openMock.mockReturnValue(null);
    await expect(viewChatFile(pdfMeta)).rejects.toMatchObject({ code: "UNSUPPORTED_VIEW" });
    expect(m.download).not.toHaveBeenCalled();
  });

  it("closes the reserved viewer when the export cannot subscribe to auth", async () => {
    const viewer = viewerStub();
    openMock.mockReturnValue(viewer as unknown as Window);
    m.getSupabase.mockImplementation(() => {
      throw new Error("auth client unavailable");
    });

    const error = await viewChatFile(pdfMeta).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "NETWORK_ERROR" });
    // The blank tab is released exactly once and no bytes were fetched. The
    // raw client message never reaches the reader.
    expect(viewer.close).toHaveBeenCalledTimes(1);
    expect(m.download).not.toHaveBeenCalled();
    expect(m.createObjectURL).not.toHaveBeenCalled();
    expect(String((error as Error).message)).not.toContain("auth client unavailable");
  });

  it("does not fake an opened viewer after sign-out during the download", async () => {
    const viewer = viewerStub();
    openMock.mockReturnValue(viewer as unknown as Window);
    let finish!: (blob: Blob) => void;
    m.download.mockImplementation(() => new Promise<Blob>((resolve) => { finish = resolve; }));
    const pending = viewChatFile(pdfMeta);
    await flush();

    fireAuth("SIGNED_OUT", null);
    finish(blobOf(PDF_BYTES));

    await expect(pending).resolves.toEqual({ status: "cancelled" });
    expect(viewer.location.href).toBe("about:blank");
    expect(viewer.close).toHaveBeenCalled();
    expect(m.createObjectURL).not.toHaveBeenCalled();
  });

  it("closes a user-closed placeholder instead of claiming a viewer opened", async () => {
    const viewer = viewerStub();
    viewer.closed = true;
    openMock.mockReturnValue(viewer as unknown as Window);
    m.download.mockResolvedValue(blobOf(PDF_BYTES));

    await expect(viewChatFile(pdfMeta)).resolves.toEqual({ status: "cancelled" });
    expect(m.createObjectURL).not.toHaveBeenCalled();
  });

  it("reports an unsupported type, then lets Save copy it honestly", async () => {
    const zip: ChatFileMeta = { ...pdfMeta, name: "photos.zip", mime: "application/zip", byteSize: 4, kind: "archive" };
    await expect(viewChatFile(zip)).rejects.toMatchObject({ code: "UNSUPPORTED_VIEW" });
    expect(m.download).not.toHaveBeenCalled();

    m.download.mockResolvedValue(blobOf("PK\u0003\u0004", "application/zip"));
    await expect(saveChatFile(zip)).resolves.toEqual({ status: "download-started" });
    expect(clicked!.download).toBe("photos.zip");
  });
});

describe("android bridge", () => {
  function android(): void {
    m.isNative = true;
    m.platform = "android";
    m.pluginAvailable = true;
    m.registerPlugin.mockReturnValue(bridge);
  }

  it("saves to Downloads only after the native plugin resolves saved:true", async () => {
    android();
    bridge.saveToDownloads.mockResolvedValue({ saved: true, name: "report.pdf" });

    await expect(saveChatFile(pdfMeta)).resolves.toEqual({
      status: "saved",
      location: "downloads",
    });

    expect(m.registerPlugin).toHaveBeenCalledWith("NorfoldFileExport");
    expect(m.signed).toHaveBeenCalledExactlyOnceWith(SIGN_KEY, 60);
    const request = bridge.saveToDownloads.mock.calls[0]![0] as {
      requestId: string; url: string; name: string; mime: string; byteSize: number;
    };
    expect(request).toEqual({
      requestId: expect.any(String),
      url: SIGNED_URL,
      name: "report.pdf",
      mime: "application/pdf",
      byteSize: PDF_BYTES.length,
    });
    // The scoped URL goes to native only: never a browser download or anchor.
    expect(m.download).not.toHaveBeenCalled();
    expect(m.createObjectURL).not.toHaveBeenCalled();
    expect(openMock).not.toHaveBeenCalled();
    expect(clicked).toBeNull();
    expect(m.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("opens the document through the native viewer and nothing else", async () => {
    android();
    bridge.openDocument.mockResolvedValue({ opened: true });

    await expect(viewChatFile(pdfMeta)).resolves.toEqual({ status: "opened" });
    expect(m.signed).toHaveBeenCalledWith(SIGN_KEY, 60);
    expect(bridge.openDocument).toHaveBeenCalledTimes(1);
    expect(m.download).not.toHaveBeenCalled();
    expect(openMock).not.toHaveBeenCalled();
  });

  it("maps a denied export without leaking native text, a URL or a token", async () => {
    android();
    bridge.saveToDownloads.mockRejectedValue({
      code: "PERMISSION_DENIED",
      message: `denied ${SIGNED_URL}`,
    });

    const error = await saveChatFile(pdfMeta).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChatFileExportError);
    expect(error).toMatchObject({
      code: "PERMISSION_DENIED",
      message: "You don't have access to this file.",
    });
    expect(String((error as Error).message)).not.toContain("token");
  });

  it("maps platform cancellation to a cancelled result, not a false save", async () => {
    android();
    bridge.saveToDownloads.mockRejectedValue({ code: "ABORTED", message: "user cancelled" });

    await expect(saveChatFile(pdfMeta)).resolves.toEqual({ status: "cancelled" });
    const requestId = bridge.saveToDownloads.mock.calls[0]![0].requestId as string;
    expect(bridge.cancelExport).toHaveBeenCalledWith({ requestId });
  });

  it("maps missing handlers and storage/size failures to their fixed codes", async () => {
    android();
    bridge.openDocument.mockRejectedValueOnce({ code: "ACTIVITY_NOT_FOUND", message: "no app" });
    await expect(viewChatFile(pdfMeta)).rejects.toMatchObject({ code: "NO_HANDLER" });

    bridge.saveToDownloads.mockRejectedValueOnce({ code: "INSUFFICIENT_STORAGE", message: "full" });
    await expect(saveChatFile(pdfMeta)).rejects.toMatchObject({ code: "INSUFFICIENT_STORAGE" });

    bridge.saveToDownloads.mockRejectedValueOnce({ code: "SIZE_MISMATCH", message: "short" });
    await expect(saveChatFile(pdfMeta)).rejects.toMatchObject({ code: "SIZE_MISMATCH" });
  });

  it("never reports saved for a plugin reply that is not saved:true", async () => {
    android();
    bridge.saveToDownloads.mockResolvedValue({ saved: false });
    await expect(saveChatFile(pdfMeta)).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });

  it("fails closed with NO_HANDLER when this Android build lacks the plugin", async () => {
    android();
    m.pluginAvailable = false;

    await expect(saveChatFile(pdfMeta)).rejects.toMatchObject({ code: "NO_HANDLER" });
    // No web fallback and no token were created for a missing native handler.
    expect(m.signed).not.toHaveBeenCalled();
    expect(m.download).not.toHaveBeenCalled();
    expect(m.createObjectURL).not.toHaveBeenCalled();
    expect(clicked).toBeNull();
  });

  it("rejects a non-Android native shell explicitly instead of promising Downloads", async () => {
    m.isNative = true;
    m.platform = "ios";

    await expect(viewChatFile(pdfMeta)).rejects.toMatchObject({ code: "NO_HANDLER" });
    expect(m.signed).not.toHaveBeenCalled();
    expect(m.download).not.toHaveBeenCalled();
  });

  it("cancels the active native request on sign-out and discards its late success", async () => {
    android();
    let finish!: (value: { saved: boolean }) => void;
    bridge.saveToDownloads.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = saveChatFile(pdfMeta);
    await flush();
    expect(bridge.saveToDownloads).toHaveBeenCalledTimes(1);

    fireAuth("SIGNED_OUT", null);
    const requestId = bridge.saveToDownloads.mock.calls[0]![0].requestId as string;
    expect(bridge.cancelExport).toHaveBeenCalledWith({ requestId });
    finish({ saved: true });

    await expect(pending).resolves.toEqual({ status: "cancelled" });
  });

  it("cancels on an A -> B -> A switch and never returns a stale saved result", async () => {
    android();
    let finish!: (value: { saved: boolean }) => void;
    bridge.saveToDownloads.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = saveChatFile(pdfMeta);
    await flush();

    fireAuth("SIGNED_IN", "account-b");
    fireAuth("SIGNED_IN", "account-a");
    const requestId = bridge.saveToDownloads.mock.calls[0]![0].requestId as string;
    expect(bridge.cancelExport).toHaveBeenCalledWith({ requestId });
    finish({ saved: true });

    await expect(pending).resolves.toEqual({ status: "cancelled" });
  });

  it("does not launch native work after sign-out during signing", async () => {
    android();
    let finish!: (url: string) => void;
    m.signed.mockImplementation(() => new Promise<string>((resolve) => { finish = resolve; }));
    const pending = saveChatFile(pdfMeta);
    await flush();

    fireAuth("SIGNED_OUT", null);
    finish(SIGNED_URL);

    await expect(pending).resolves.toEqual({ status: "cancelled" });
    expect(bridge.saveToDownloads).not.toHaveBeenCalled();
  });

  it("allows only one active export per account at a time", async () => {
    android();
    let finish!: (value: { saved: boolean }) => void;
    bridge.saveToDownloads.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const first = saveChatFile(pdfMeta);
    await flush();

    // A second press is told the other action is still running; it is not
    // collapsed into a cancellation the reader would see as silence.
    await expect(saveChatFile(pdfMeta)).rejects.toMatchObject({
      code: "BUSY",
      message: "Another file action is still finishing. Try again in a moment.",
    });
    expect(bridge.saveToDownloads).toHaveBeenCalledTimes(1);

    finish({ saved: true });
    await expect(first).resolves.toEqual({ status: "saved", location: "downloads" });
  });
});

describe("saveChatMedia: one platform-chosen save path", () => {
  function androidPlatform(): void {
    m.isNative = true;
    m.platform = "android";
    m.pluginAvailable = true;
    m.registerPlugin.mockReturnValue(bridge);
  }

  it.each([
    ["an image", imageMeta, "sticker.gif", "image/gif"],
    ["audio", audioMeta, "voice.m4a", "audio/mp4"],
    ["a video", videoMeta, "clip.mp4", "video/mp4"],
  ] as const)("saves %s through the native bridge without resolving the blob", async (_label, meta, name, mime) => {
    androidPlatform();
    bridge.saveToDownloads.mockResolvedValue({ saved: true, name });
    const objectUrl = vi.fn(() => "blob:preview");

    await expect(saveChatMedia(meta, { objectUrl })).resolves.toEqual({
      status: "saved",
      location: "downloads",
    });

    // The row's own blob is never touched: no fetch, no new object URL, no
    // anchor. The bridge streams the signed Storage URL itself.
    expect(objectUrl).not.toHaveBeenCalled();
    expect(m.download).not.toHaveBeenCalled();
    expect(m.createObjectURL).not.toHaveBeenCalled();
    expect(clicked).toBeNull();

    const request = bridge.saveToDownloads.mock.calls[0]![0] as {
      url: string; name: string; mime: string; byteSize: number;
    };
    expect(request).toMatchObject({ url: SIGNED_URL, name, mime, byteSize: meta.byteSize });
    expect(m.signed).toHaveBeenCalledExactlyOnceWith(meta.key, 60);
  });

  it("uses the ordinary anchor on the web and never the bridge", async () => {
    await expect(saveChatMedia(imageMeta, { objectUrl: "blob:preview" }))
      .resolves.toEqual({ status: "download-started" });

    expect(clicked!.download).toBe("sticker.gif");
    expect(clicked!.href).toBe("blob:preview");
    expect(bridge.saveToDownloads).not.toHaveBeenCalled();
    expect(m.signed).not.toHaveBeenCalled();
    // The row's preview URL stays the row's to revoke; this path never makes a
    // second object URL and never releases the caller's.
    expect(m.download).not.toHaveBeenCalled();
    expect(m.createObjectURL).not.toHaveBeenCalled();
    expect(m.revokeObjectURL).not.toHaveBeenCalled();
    // A caller-supplied blob URL is already in this origin, so the save must
    // read no session at all: no client, no `beginOperation` (it would subscribe
    // through onAuthStateChange) and no `captureAccount`/`assertSameAccount`
    // (they call getSession). Without this pin the component suite, which
    // provides no Supabase session, silently stopped downloading.
    expect(m.getSupabase).not.toHaveBeenCalled();
    expect(m.getSession).not.toHaveBeenCalled();
    expect(m.onAuthStateChange).not.toHaveBeenCalled();
  });

  it("falls back to its own authenticated fetch when the row has no blob yet", async () => {
    m.download.mockResolvedValue(blobOf("GIF89a", "image/gif"));

    await expect(saveChatMedia({ ...imageMeta, byteSize: 6 }))
      .resolves.toEqual({ status: "download-started" });

    expect(m.download).toHaveBeenCalledExactlyOnceWith(SIGN_KEY);
    expect(m.createObjectURL).toHaveBeenCalledTimes(1);
    expect(clicked!.download).toBe("sticker.gif");
    expect(bridge.saveToDownloads).not.toHaveBeenCalled();
  });

  it("treats a missing web blob as a gone file, not a silent success", async () => {
    await expect(saveChatMedia(imageMeta, { objectUrl: () => null })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "That file is no longer available.",
    });
    expect(clicked).toBeNull();
  });

  it("refuses any non-blob URL instead of handing it to an anchor", async () => {
    await expect(saveChatMedia(imageMeta, { objectUrl: SIGNED_URL })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    expect(clicked).toBeNull();
    expect(bridge.saveToDownloads).not.toHaveBeenCalled();
  });

  it("surfaces a full-disk refusal with the fixed storage copy and no save", async () => {
    androidPlatform();
    bridge.saveToDownloads.mockRejectedValue({ code: "INSUFFICIENT_STORAGE", message: "full /data/..." });

    const error = await saveChatMedia(videoMeta).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChatFileExportError);
    expect(error).toMatchObject({
      code: "INSUFFICIENT_STORAGE",
      message: "There isn't enough free space to save that file.",
    });
    expect(clicked).toBeNull();
    expect(m.download).not.toHaveBeenCalled();
  });

  it("allows only one media save per account at a time", async () => {
    androidPlatform();
    let finish!: (value: { saved: boolean }) => void;
    bridge.saveToDownloads.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const first = saveChatMedia(videoMeta);
    await flush();

    // A second press while the first is settling is told, not ignored silently.
    await expect(saveChatMedia(videoMeta)).rejects.toMatchObject({ code: "BUSY" });
    expect(bridge.saveToDownloads).toHaveBeenCalledTimes(1);

    finish({ saved: true });
    await expect(first).resolves.toEqual({ status: "saved", location: "downloads" });
  });

  it.each([
    ["photos.zip", "photos.zip", "application/zip"],
    ["portrait.heic", "portrait.heic", "image/heic"],
    ["report.docx", "report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["blob.psd", "blob.psd", "application/octet-stream"],
  ] as const)("still saves %s declared as octet-stream", async (name, expectedName, expectedMime) => {
    androidPlatform();
    bridge.saveToDownloads.mockResolvedValue({ saved: true });

    const meta: ChatFileMeta = { ...imageMeta, name, mime: "application/octet-stream", kind: "file" };
    await expect(saveChatMedia(meta)).resolves.toEqual({ status: "saved", location: "downloads" });

    // Only the copy's type changes; the bytes are always saved.
    expect(bridge.saveToDownloads.mock.calls[0]![0]).toMatchObject({
      name: expectedName,
      mime: expectedMime,
      byteSize: imageMeta.byteSize,
    });
  });
});

describe("saveChatPhoto: the viewer-held-bytes lane", () => {
  const CHUNK = 512 * 1024;

  function androidPlatform(): void {
    m.isNative = true;
    m.platform = "android";
    m.pluginAvailable = true;
    m.registerPlugin.mockReturnValue(bridge);
  }

  it("writes the viewer's bytes in ≤512 KiB chunks, then finishes the handle", async () => {
    androidPlatform();
    const decoded: number[] = [];
    bridge.beginPhotoSave.mockResolvedValue({ handle: "handle-1" });
    bridge.appendPhotoChunk.mockImplementation((request: { base64: string }) => {
      const size = atob(request.base64).length;
      decoded.push(size);
      return Promise.resolve({ written: decoded.reduce((sum, value) => sum + value, 0) });
    });
    bridge.finishPhotoSave.mockResolvedValue({ saved: true, name: PHOTO_NAME });

    // Two full chunks and a remainder: three appends, none above the cap.
    const size = CHUNK * 2 + 100;
    const attachment: ChatPhotoAttachment = { id: PHOTO_ID, mime: "image/jpeg", byteSize: size };
    const bytes = photoBytes(size);

    await expect(saveChatPhoto(attachment, { bytes })).resolves.toEqual({
      status: "saved",
      location: "downloads",
    });

    expect(bridge.beginPhotoSave).toHaveBeenCalledWith({
      requestId: expect.any(String),
      name: PHOTO_NAME,
      mime: "image/jpeg",
      byteSize: size,
    });
    expect(bridge.appendPhotoChunk).toHaveBeenCalledTimes(3);
    expect(decoded).toEqual([CHUNK, CHUNK, 100]);
    for (const value of decoded) expect(value).toBeLessThanOrEqual(CHUNK);
    expect(bridge.finishPhotoSave).toHaveBeenCalledExactlyOnceWith({ handle: "handle-1" });
    // No URL was signed and no object URL was created: the mock exposes no
    // storage API at all, so a resolve proves the network lane was never used.
    expect(m.signPhoto).not.toHaveBeenCalled();
    expect(m.createObjectURL).not.toHaveBeenCalled();
    expect(clicked).toBeNull();
    expect(bridge.saveToDownloads).not.toHaveBeenCalled();
  });

  it("refuses when the viewer's bytes do not match the declared size", async () => {
    androidPlatform();

    await expect(saveChatPhoto(photoAttachment, { bytes: photoBytes(PHOTO_SIZE - 1) }))
      .rejects.toMatchObject({
        code: "SIZE_MISMATCH",
        message: "That file could not be exported intact. Try again.",
      });
    expect(bridge.beginPhotoSave).not.toHaveBeenCalled();
    expect(m.signPhoto).not.toHaveBeenCalled();
  });

  it("refuses on Android when no bytes were supplied, without signing", async () => {
    androidPlatform();

    await expect(saveChatPhoto(photoAttachment)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bridge.beginPhotoSave).not.toHaveBeenCalled();
    expect(m.signPhoto).not.toHaveBeenCalled();
    expect(clicked).toBeNull();
  });

  it("surfaces SIZE_MISMATCH and cancels when a chunk lands out of order", async () => {
    androidPlatform();
    bridge.beginPhotoSave.mockResolvedValue({ handle: "handle-2" });
    bridge.appendPhotoChunk.mockResolvedValue({ written: PHOTO_SIZE - 1 });

    await expect(saveChatPhoto(photoAttachment, { bytes: PHOTO_BYTES })).rejects.toMatchObject({
      code: "SIZE_MISMATCH",
      message: "That file could not be exported intact. Try again.",
    });
    expect(bridge.finishPhotoSave).not.toHaveBeenCalled();
    expect(bridge.cancelPhotoSave).toHaveBeenCalledExactlyOnceWith({ handle: "handle-2" });
    expect(m.signPhoto).not.toHaveBeenCalled();
  });

  it("cancels the open handle when the account signs out mid-save", async () => {
    androidPlatform();
    bridge.beginPhotoSave.mockResolvedValue({ handle: "handle-3" });
    let release!: (value: { written: number }) => void;
    let started!: () => void;
    const reachedAppend = new Promise<void>((resolve) => { started = resolve; });
    bridge.appendPhotoChunk.mockImplementation(() => new Promise((resolve) => {
      release = resolve;
      started();
    }));

    const pending = saveChatPhoto(photoAttachment, { bytes: PHOTO_BYTES });
    await reachedAppend;
    fireAuth("SIGNED_OUT", null);
    release({ written: PHOTO_SIZE });

    await expect(pending).resolves.toEqual({ status: "cancelled" });
    expect(bridge.cancelPhotoSave).toHaveBeenCalledExactlyOnceWith({ handle: "handle-3" });
    expect(bridge.finishPhotoSave).not.toHaveBeenCalled();
    expect(clicked).toBeNull();
  });

  it("cancels a handle that arrives after the account already signed out", async () => {
    androidPlatform();
    let open!: (value: { handle: string }) => void;
    let begun!: () => void;
    const reachedBegin = new Promise<void>((resolve) => { begun = resolve; });
    bridge.beginPhotoSave.mockImplementation(() => new Promise((resolve) => {
      open = resolve;
      begun();
    }));

    const pending = saveChatPhoto(photoAttachment, { bytes: PHOTO_BYTES });
    await reachedBegin;
    fireAuth("SIGNED_OUT", null);
    open({ handle: "handle-5" });

    await expect(pending).resolves.toEqual({ status: "cancelled" });
    expect(bridge.cancelPhotoSave).toHaveBeenCalledExactlyOnceWith({ handle: "handle-5" });
    expect(bridge.appendPhotoChunk).not.toHaveBeenCalled();
    expect(bridge.finishPhotoSave).not.toHaveBeenCalled();
  });

  it("uses the ordinary anchor on the web and never touches the bridge", async () => {
    await expect(saveChatPhoto(photoAttachment, { objectUrl: "blob:preview" }))
      .resolves.toEqual({ status: "download-started" });

    expect(clicked!.download).toBe(PHOTO_NAME);
    expect(clicked!.href).toBe("blob:preview");
    expect(bridge.beginPhotoSave).not.toHaveBeenCalled();
    expect(bridge.saveToDownloads).not.toHaveBeenCalled();
    expect(m.signPhoto).not.toHaveBeenCalled();
    expect(m.download).not.toHaveBeenCalled();
    expect(m.createObjectURL).not.toHaveBeenCalled();
  });

  it("keeps the 20 MB ceiling and refuses a non-photo row before the bridge", async () => {
    androidPlatform();
    await expect(saveChatPhoto({ ...photoAttachment, byteSize: 20 * 1024 * 1024 + 1 },
      { bytes: photoBytes(PHOTO_SIZE) }))
      .rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(saveChatPhoto({ ...photoAttachment, byteSize: 0 }))
      .rejects.toMatchObject({ code: "INVALID_REQUEST" });
    // A durable row is untrusted input here: checkedPhoto() re-reads the MIME
    // at runtime, so the test hands it one the attachment type does not admit.
    const nonPhoto = { ...photoAttachment, mime: "text/html" } as unknown as ChatPhotoAttachment;
    await expect(saveChatPhoto(nonPhoto))
      .rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(saveChatPhoto({ ...photoAttachment, id: "attachments/" + PHOTO_ID }))
      .rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(bridge.beginPhotoSave).not.toHaveBeenCalled();
    expect(m.signPhoto).not.toHaveBeenCalled();
  });

  it("still refuses a forged attachments/ chat-file marker", async () => {
    // The chat-file guard is unchanged: `attachments/...` is a media key.
    await expect(saveChatFile({ ...pdfMeta, key: "attachments/other/file.pdf" }))
      .rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(isSignableChatFileKey("attachments/other/file.pdf")).toBe(false);
    expect(isSignableChatFileKey("attachments/other")).toBe(false);
    expect(m.download).not.toHaveBeenCalled();
    expect(bridge.saveToDownloads).not.toHaveBeenCalled();
  });

  it("allows only one photo save per account at a time", async () => {
    androidPlatform();
    let open!: (value: { handle: string }) => void;
    let begun!: () => void;
    const reachedBegin = new Promise<void>((resolve) => { begun = resolve; });
    bridge.beginPhotoSave.mockImplementation(() => new Promise((resolve) => {
      open = resolve;
      begun();
    }));
    const first = saveChatPhoto(photoAttachment, { bytes: PHOTO_BYTES });
    await reachedBegin;

    await expect(saveChatPhoto(photoAttachment, { bytes: PHOTO_BYTES }))
      .rejects.toMatchObject({ code: "BUSY" });
    expect(bridge.beginPhotoSave).toHaveBeenCalledTimes(1);

    open({ handle: "handle-4" });
    bridge.appendPhotoChunk.mockResolvedValue({ written: PHOTO_SIZE });
    bridge.finishPhotoSave.mockResolvedValue({ saved: true });
    await expect(first).resolves.toEqual({ status: "saved", location: "downloads" });
  });
});

describe("error contract", () => {
  it("is a real Error with the frozen code union", () => {
    const error = new ChatFileExportError("NOT_FOUND", "That file is no longer available.");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ChatFileExportError");
    expect(error.code).toBe("NOT_FOUND");
    expect(error.message).toBe("That file is no longer available.");
  });
});
