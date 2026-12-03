// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  isNative: true,
  platform: "android",
  pluginAvailable: true,
  registerPlugin: vi.fn(),
  bridge: {} as Record<string, ReturnType<typeof vi.fn>>,
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => m.isNative,
    getPlatform: () => m.platform,
    isPluginAvailable: () => m.pluginAvailable,
  },
  registerPlugin: (name: string) => m.registerPlugin(name),
}));

const TOKEN = "11111111-1111-4111-8111-111111111111";
const OTHER_TOKEN = "11111111-1111-4111-8111-222222222222";
const CONVERSATION = "11111111-1111-4111-8111-333333333333";

function item(overrides: Partial<{ index: number; name: string; mime: string; size: number }> = {}) {
  return { index: 0, name: "Report.pdf", mime: "application/pdf", size: 1024, ...overrides };
}

function preview(overrides: Partial<{
  token: string;
  text: string;
  items: ReturnType<typeof item>[];
  refused: Array<{ name: string; reason: string }>;
}> = {}) {
  return { token: TOKEN, text: "", items: [item()], refused: [], ...overrides };
}

function freshBridge() {
  m.bridge = {
    pending: vi.fn().mockResolvedValue({ pending: false }),
    consume: vi.fn(),
    discard: vi.fn().mockResolvedValue({ discarded: true }),
    readSharedItem: vi.fn(),
    addListener: vi.fn().mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) }),
  };
}

beforeEach(() => {
  vi.resetModules();
  m.isNative = true;
  m.platform = "android";
  m.pluginAvailable = true;
  m.registerPlugin.mockReset();
  freshBridge();
  m.registerPlugin.mockReturnValue(m.bridge);
});

describe("shareTarget", () => {
  it("reports unsupported on web and never registers the plugin", async () => {
    m.isNative = false;
    const service = await import("./shareTarget");

    expect(service.shareTargetSupported()).toBe(false);
    expect(await service.pendingShare()).toBeNull();
    await expect(service.consumeShare(TOKEN)).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(service.discardShare(TOKEN)).resolves.toBeUndefined();
    expect(m.registerPlugin).not.toHaveBeenCalled();
  });

  it("registers the Android bridge lazily on first use", async () => {
    m.bridge.pending = vi.fn().mockResolvedValue({ pending: true, share: preview() });
    const service = await import("./shareTarget");

    // Import alone touches nothing.
    expect(m.registerPlugin).not.toHaveBeenCalled();
    expect(service.shareTargetSupported()).toBe(true);
    expect(m.registerPlugin).toHaveBeenCalledWith("NorfoldShareTarget");
    expect((await service.pendingShare())?.token).toBe(TOKEN);
  });

  it("reads the pending share before consuming it", async () => {
    m.bridge.pending = vi.fn().mockResolvedValue({
      pending: true,
      share: preview({ items: [item()], refused: [{ name: "setup.exe", reason: "refused_type" }] }),
    });
    m.bridge.consume = vi.fn().mockResolvedValue({ share: preview() });
    const service = await import("./shareTarget");

    const pending = await service.pendingShare();
    expect(pending?.items).toHaveLength(1);
    expect(pending?.refused).toEqual([{ name: "setup.exe", reason: "refused_type" }]);

    const consumed = await service.consumeShare(TOKEN);
    expect(consumed.token).toBe(TOKEN);
    expect(m.bridge.pending.mock.invocationCallOrder[0]!)
      .toBeLessThan(m.bridge.consume.mock.invocationCallOrder[0]!);
    expect(m.bridge.consume).toHaveBeenCalledWith({ token: TOKEN });
  });

  it("discards the token on cancel and tolerates an already-gone share", async () => {
    const service = await import("./shareTarget");
    const discard = m.bridge.discard;
    if (!discard) throw new Error("discard bridge was not registered");

    await service.discardShare(TOKEN);
    expect(discard).toHaveBeenCalledWith({ token: TOKEN });

    discard.mockRejectedValueOnce(new Error("gone"));
    await expect(service.discardShare(TOKEN)).resolves.toBeUndefined();
    // A malformed token never reaches native.
    discard.mockClear();
    await service.discardShare("../../cache");
    expect(discard).not.toHaveBeenCalled();
  });

  it("treats a throwing bridge as nothing pending, and a failed claim as unavailable", async () => {
    m.bridge.pending = vi.fn().mockRejectedValue(new Error("bridge down"));
    m.bridge.consume = vi.fn().mockRejectedValue(new Error("bridge down"));
    const service = await import("./shareTarget");

    expect(await service.pendingShare()).toBeNull();
    await expect(service.consumeShare(TOKEN)).rejects.toMatchObject({
      code: "INVALID_SHARE",
    });
  });

  it("rejects a payload that names a different token than it was asked for", async () => {
    m.bridge.consume = vi.fn().mockResolvedValue({ share: preview({ token: OTHER_TOKEN }) });
    const service = await import("./shareTarget");

    await expect(service.consumeShare(TOKEN)).rejects.toMatchObject({
      code: "INVALID_SHARE",
    });
  });

  it("hands staged files to one conversation exactly once", async () => {
    m.bridge.consume = vi.fn().mockResolvedValue({
      share: preview({ text: "Look", items: [item({ size: 2, name: "hi.txt", mime: "text/plain" })] }),
    });
    m.bridge.readSharedItem = vi.fn().mockResolvedValue({
      base64: "aGk=", // "hi"
      nextOffset: 2,
      size: 2,
    });
    const service = await import("./shareTarget");

    expect(service.handOffShare(TOKEN, CONVERSATION)).toBe(true);
    expect(service.hasHandoffShareFor(CONVERSATION)).toBe(true);

    const files = await service.takePendingShareFor(CONVERSATION);
    expect(files).toHaveLength(1);
    expect(files[0]!.name).toBe("hi.txt");
    expect(files[0]!.type).toBe("text/plain");
    expect(files[0]!.size).toBe(2);
    expect(m.bridge.readSharedItem).toHaveBeenCalledWith({
      token: TOKEN,
      index: 0,
      offset: 0,
      length: 2,
    });

    // Second take is empty: the handoff was consumed and the native copy freed.
    expect(await service.takePendingShareFor(CONVERSATION)).toEqual([]);
    expect(m.bridge.consume).toHaveBeenCalledTimes(1);
    expect(m.bridge.discard).toHaveBeenCalledWith({ token: TOKEN });
    expect(service.hasHandoffShareFor(CONVERSATION)).toBe(false);
  });

  it("does not hand a share to a different conversation", async () => {
    const service = await import("./shareTarget");
    expect(service.handOffShare(TOKEN, CONVERSATION)).toBe(true);
    expect(await service.takePendingShareFor(OTHER_TOKEN)).toEqual([]);
    expect(m.bridge.consume).not.toHaveBeenCalled();
  });

  it("drops the staged copy when a chunk does not match the declared size", async () => {
    m.bridge.consume = vi.fn().mockResolvedValue({
      share: preview({ items: [item({ size: 3, name: "cut.bin", mime: "application/octet-stream" })] }),
    });
    m.bridge.readSharedItem = vi.fn().mockResolvedValue({ base64: "aGk=", nextOffset: 2, size: 3 });
    const service = await import("./shareTarget");

    service.handOffShare(TOKEN, CONVERSATION);
    expect(await service.takePendingShareFor(CONVERSATION)).toEqual([]);
    expect(m.bridge.discard).toHaveBeenCalledWith({ token: TOKEN });
  });

  it("refuses a payload with an unsafe token, an over-cap size or a misaligned index", async () => {
    m.bridge.pending = vi.fn()
      .mockResolvedValueOnce({ pending: true, share: preview({ token: "../../cache" }) })
      .mockResolvedValueOnce({ pending: true, share: preview({ items: [item({ size: 20 * 1024 * 1024 + 1 })] }) })
      .mockResolvedValueOnce({ pending: true, share: preview({ items: [item({ index: 1 })] }) });
    const service = await import("./shareTarget");

    expect(await service.pendingShare()).toBeNull();
    expect(await service.pendingShare()).toBeNull();
    expect(await service.pendingShare()).toBeNull();
  });

  it("accepts only a well-formed token and a named destination", async () => {
    const service = await import("./shareTarget");
    expect(service.handOffShare(TOKEN, CONVERSATION)).toBe(true);
    expect(service.handOffShare(OTHER_TOKEN, CONVERSATION)).toBe(true);
    expect(service.handOffShare("not-a-token", CONVERSATION)).toBe(false);
    expect(service.handOffShare(TOKEN, "   ")).toBe(false);
    expect(service.hasHandoffShareFor(CONVERSATION)).toBe(true);
  });

  it("notifies subscribers after a destination is recorded", async () => {
    const service = await import("./shareTarget");
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = service.subscribeShareHandoff(first);
    service.subscribeShareHandoff(second);

    expect(service.handOffShare(TOKEN, CONVERSATION)).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith(CONVERSATION);
    // The announcement does not consume the handoff: the composer still takes it.
    expect(service.hasHandoffShareFor(CONVERSATION)).toBe(true);

    // Unsubscribing removes exactly its own subscription.
    offFirst();
    service.handOffShare(OTHER_TOKEN, CONVERSATION);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it("keeps notifying the other listeners when one throws", async () => {
    const service = await import("./shareTarget");
    const broken = vi.fn(() => { throw new Error("subscriber failed"); });
    const healthy = vi.fn();
    service.subscribeShareHandoff(broken);
    service.subscribeShareHandoff(healthy);

    expect(service.handOffShare(TOKEN, CONVERSATION)).toBe(true);
    expect(broken).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledTimes(1);
    // A throwing listener does not roll the destination back either.
    expect(service.hasHandoffShareFor(CONVERSATION)).toBe(true);
  });

  it("treats each subscription independently and unsubscribes safely twice", async () => {
    const service = await import("./shareTarget");
    const listener = vi.fn();
    const offFirst = service.subscribeShareHandoff(listener);
    service.subscribeShareHandoff(listener);

    offFirst();
    service.handOffShare(TOKEN, CONVERSATION);
    // The second subscription of the same function survives the first removal.
    expect(listener).toHaveBeenCalledTimes(1);

    expect(() => offFirst()).not.toThrow();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("shareTarget text handoff", () => {
  const LINK = "https://findbackapp.social/api/share/11111111-1111-4111-8111-444444444444";

  it("hands one link to one conversation exactly once", async () => {
    const service = await import("./shareTarget");

    expect(service.handOffText(CONVERSATION, LINK)).toBe(true);
    expect(service.hasTextHandoffFor(CONVERSATION)).toBe(true);
    expect(service.takePendingTextFor(CONVERSATION)).toBe(LINK);

    // The slot is cleared before it returns, so a remount cannot replay it.
    expect(service.hasTextHandoffFor(CONVERSATION)).toBe(false);
    expect(service.takePendingTextFor(CONVERSATION)).toBeNull();
  });

  it("does not hand a link to a different conversation", async () => {
    const service = await import("./shareTarget");
    expect(service.handOffText(CONVERSATION, LINK)).toBe(true);
    expect(service.takePendingTextFor(OTHER_TOKEN)).toBeNull();
    expect(service.hasTextHandoffFor(CONVERSATION)).toBe(true);
  });

  it("accepts only a named destination and a non-empty link", async () => {
    const service = await import("./shareTarget");
    expect(service.handOffText("   ", LINK)).toBe(false);
    expect(service.handOffText(CONVERSATION, "   ")).toBe(false);
    expect(service.hasTextHandoffFor(CONVERSATION)).toBe(false);
  });

  it("notifies subscribers after a link is recorded without consuming it", async () => {
    const service = await import("./shareTarget");
    const first = vi.fn();
    const second = vi.fn();
    const offFirst = service.subscribeTextHandoff(first);
    service.subscribeTextHandoff(second);

    expect(service.handOffText(CONVERSATION, LINK)).toBe(true);
    expect(first).toHaveBeenCalledWith(CONVERSATION);
    expect(second).toHaveBeenCalledWith(CONVERSATION);
    expect(service.hasTextHandoffFor(CONVERSATION)).toBe(true);

    offFirst();
    service.handOffText(CONVERSATION, LINK);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it("keeps notifying the other listeners when one throws", async () => {
    const service = await import("./shareTarget");
    const broken = vi.fn(() => { throw new Error("subscriber failed"); });
    const healthy = vi.fn();
    service.subscribeTextHandoff(broken);
    service.subscribeTextHandoff(healthy);

    expect(service.handOffText(CONVERSATION, LINK)).toBe(true);
    expect(broken).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(service.hasTextHandoffFor(CONVERSATION)).toBe(true);
  });

  it("replaces an unclaimed link with a newer one", async () => {
    const service = await import("./shareTarget");
    const second = "https://findbackapp.social/api/share/11111111-1111-4111-8111-555555555555";
    expect(service.handOffText(CONVERSATION, LINK)).toBe(true);
    expect(service.handOffText(CONVERSATION, second)).toBe(true);
    expect(service.takePendingTextFor(CONVERSATION)).toBe(second);
  });
});
