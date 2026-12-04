// @vitest-environment jsdom
import { act } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

// SettingsPage renders the shared TopUtilities, whose unread-badge owner is
// auth-scoped. This suite exercises local tools, not sign-in state.
vi.mock("../auth", () => ({
  useAuth: () => ({ user: { id: "test-reader" }, booting: false, bootError: null }),
}));

import { ApplicationAiService } from "../services/ai/applicationAi";
import { NEEDLE_DESCRIPTOR } from "../services/ai/modelDescriptors";
import { LocalIntelligence } from "./LocalIntelligence";

afterEach(cleanup);

function nativeService(supportedAbis: () => Promise<string[]> = async () => ["arm64-v8a"]) {
  return new ApplicationAiService({ android: true, driver: {
    supportedAbis,
    rootDir: async () => "/private/models", freeBytes: async () => 2e9,
    stagedSize: async () => 0, readJournalText: async () => null,
    download: async () => { throw new Error("Unexpected transfer"); },
    cancelDownload: async () => {}, hashFile: async () => { throw new Error("missing"); },
    promoteFile: async () => {}, removeFile: async () => {},
  }, needle: {
    bridgeName: "needle-cact", unload: async () => {}, isNeedleAvailable: async () => false,
    loadModel: async () => 2, embeddingDimension: async () => 2, embedNeedleTexts: async () => [],
    initTools: async () => {}, completeJson: async () => "{}",
  } });
}

describe("Local intelligence", () => {
  it("shows ordinary search fallback and honest Android availability without downloads", async () => {
    const service = new ApplicationAiService({ android: false });
    const download = vi.spyOn(service, "download");
    render(<MemoryRouter><LocalIntelligence service={service} /></MemoryRouter>);
    expect(screen.getByRole("heading", { name: "Local tools", level: 1 })).toBeTruthy();
    expect(await screen.findByText("Downloads need the Android app.")).toBeTruthy();
    expect(screen.getByText(/normal search works without this helper/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Downloaded models" }).getAttribute("href")).toBe("/settings/local-intelligence/downloads");
    // The management row states its purpose compactly, not as a catalogue.
    expect(screen.getByText("Manage downloads and free up space.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /download/i })).toBeNull();
    // Possible Matches is one row now; on web it says what it needs.
    expect(screen.getByText("Text matching needs the Android app.")).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(download).not.toHaveBeenCalled();
  });
  it("subscribes to verified helper state without exposing rejected models or lab controls", async () => {
    const service = nativeService();
    await service.ready;
    const { container } = render(<MemoryRouter><LocalIntelligence service={service} /></MemoryRouter>);
    await screen.findByText("Not downloaded");
    // The platform where Possible Matches runs states its basis once, in the
    // row's secondary line.
    expect(screen.getByText(/text, category, date and location/i)).toBeTruthy();
    expect(screen.getByText(/photo matching isn't available/i)).toBeTruthy();
    act(() => {
      service.manager.dispatch(NEEDLE_DESCRIPTOR.modelId, { type: "QUEUE_DOWNLOAD", userInitiated: true });
      service.manager.dispatch(NEEDLE_DESCRIPTOR.modelId, { type: "START" });
      service.manager.dispatch(NEEDLE_DESCRIPTOR.modelId, { type: "VERIFY_START" });
      service.manager.dispatch(NEEDLE_DESCRIPTOR.modelId, { type: "VERIFY_OK", actualSha256: NEEDLE_DESCRIPTOR.sha256 });
    });
    expect(await screen.findByText("Installed")).toBeTruthy();
    expect(container.textContent).not.toMatch(/Qwen|Smol|benchmark|runtime|checksum|Advanced|Balanced|Best/);
    expect(screen.queryByRole("button", { name: /download/i })).toBeNull();
  });
  it("does not leave a user stranded when the model store cannot be read", async () => {
    const service = nativeService();
    await service.ready;
    // The canonical storage-verification failure: the file store is unreadable.
    act(() => {
      service.manager.dispatch(NEEDLE_DESCRIPTOR.modelId, { type: "FAIL", reason: "Model storage could not be verified. Retry from AI & Models." });
    });
    render(<MemoryRouter><LocalIntelligence service={service} /></MemoryRouter>);
    await screen.findByText(/couldn't check the downloaded files/i);
    expect(screen.queryByText("Try reopening Norfold.")).toBeNull();
  });
  it("waits for the compatibility check and then offers the download", async () => {
    let finish!: (abis: string[]) => void;
    const service = nativeService(() => new Promise<string[]>((resolve) => { finish = resolve; }));
    render(<MemoryRouter><LocalIntelligence service={service} /></MemoryRouter>);
    expect(screen.getByText("Checking downloads…")).toBeTruthy();
    expect(service.compatibility(NEEDLE_DESCRIPTOR.modelId).state).toBe("unknown");
    expect(screen.queryByRole("button", { name: /download/i })).toBeNull();
    await act(async () => finish(["arm64-v8a"]));
    expect(service.compatibility(NEEDLE_DESCRIPTOR.modelId).state).toBe("compatible");
    expect(await screen.findByRole("button", { name: "Download" })).toBeTruthy();
  });
});
