// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchPreferences: vi.fn(),
  setPreference: vi.fn(),
  backup: {
    status: vi.fn(() => ({ kind: "off", enabled: false })),
    subscribe: vi.fn(() => () => undefined),
    inspect: vi.fn(async () => ({ kind: "listed", backups: [], readAt: 0, usage: { objects: 0, bytes: 0, complete: true } })),
  },
  update: vi.fn(),
}));

vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "reader" } }) }));
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => ({ status: "ready" }) }));
vi.mock("../services/messaging/runtime", () => ({
  fetchMessagingPreferences: mocks.fetchPreferences,
  setMessagingPreference: mocks.setPreference,
  refreshMessaging: vi.fn(),
  webInstallationId: () => "device",
}));
vi.mock("../services/accountRules", async (original) => {
  const mod = await original<typeof import("../services/accountRules")>();
  return { ...mod, fetchContactRules: async () => mod.DEFAULT_CONTACT_RULES };
});
vi.mock("../services/messaging/backupRuntime", () => ({ driveBackup: () => mocks.backup }));
// Partial mock: the page renders BackupSettings, whose motion helpers import
// the appearance module's reduced-motion exports. Only the appearance hook and
// the accent list are replaced; everything else stays real.
vi.mock("../appearance", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../appearance")>();
  return {
    ...mod,
    useAppearance: () => ({ settings: { highQualityPhoto: false }, update: mocks.update }),
    ACCENT_OPTIONS: [],
  };
});

import { MessagingPrivacy } from "./MessagingPrivacy";

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("Chat settings", () => {
  it("combines the three real sections under one page heading", async () => {
    mocks.fetchPreferences.mockResolvedValue({ openMessages: false, readReceipts: false });
    mocks.setPreference.mockResolvedValue({ openMessages: true, readReceipts: false });
    render(<MemoryRouter><MessagingPrivacy /></MemoryRouter>);

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1, name: "Chat" })).toBeTruthy();
    for (const name of ["Who can message you", "Chat backup", "Media & uploads"]) {
      expect(screen.getByRole("heading", { level: 2, name })).toBeTruthy();
    }
    // Contact rules belong to Chat, beside the auto-connect switch: one group
    // chooses who may start, the other chooses whether an allowed start
    // connects immediately.
    expect(await screen.findByLabelText("Who can start a conversation with you")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Chats" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Blocked accounts" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Privacy policy" })).toBeNull();
    fireEvent.click(await screen.findByRole("switch", { name: /Accept new requests automatically/ }));
    await waitFor(() => expect(mocks.setPreference).toHaveBeenCalledWith("reader", "openMessages", true));
    expect(screen.getByRole("button", { name: "Connect Google Drive" })).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: /High quality photos/ }));
    expect(mocks.update).toHaveBeenCalledWith({ highQualityPhoto: true });
  });
});
