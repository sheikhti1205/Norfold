// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchPreferences: vi.fn(),
  setPreference: vi.fn(),
  fetchRules: vi.fn(),
  saveRules: vi.fn(),
  user: { id: "reader" },
  backup: {
    status: vi.fn(() => ({ kind: "off", enabled: false })),
    subscribe: vi.fn(() => () => undefined),
    inspect: vi.fn(async () => ({ kind: "listed", backups: [], readAt: 0, usage: { objects: 0, bytes: 0, complete: true } })),
  },
  update: vi.fn(),
}));

vi.mock("../auth", () => ({ useAuth: () => ({ user: mocks.user }) }));
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => ({ status: "ready" }) }));
vi.mock("../services/messaging/runtime", () => ({
  fetchMessagingPreferences: mocks.fetchPreferences,
  setMessagingPreference: mocks.setPreference,
  refreshMessaging: vi.fn(),
  webInstallationId: () => "device",
}));
vi.mock("../services/accountRules", async (original) => {
  const mod = await original<typeof import("../services/accountRules")>();
  return {
    ...mod,
    fetchContactRules: () => mocks.fetchRules(),
    saveContactRules: (next: unknown) => mocks.saveRules(next),
  };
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

const RULES = { messageFrom: "ANYONE", connectFrom: "ANYONE", showContact: "CONNECTED" };

beforeEach(() => {
  mocks.fetchPreferences.mockResolvedValue({ openMessages: false, readReceipts: false });
  mocks.fetchRules.mockResolvedValue({ ...RULES });
  mocks.saveRules.mockImplementation(async (next: unknown) => next);
});

afterEach(() => { cleanup(); vi.clearAllMocks(); mocks.user = { id: "reader" }; });

describe("Chat settings", () => {
  it("combines the three real sections under one page heading", async () => {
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

  it("shows no rule control until the server's row has been read", async () => {
    let resolveRules!: (value: typeof RULES) => void;
    mocks.fetchRules.mockReturnValue(new Promise((resolve) => { resolveRules = resolve; }));
    render(<MemoryRouter><MessagingPrivacy /></MemoryRouter>);

    // The permissive defaults are never rendered as if they were the account's
    // setting, so there is nothing to change while the read is in flight.
    expect(await screen.findByText("Loading your contact rules…")).toBeTruthy();
    expect(screen.queryByLabelText("Who can start a conversation with you")).toBeNull();

    resolveRules({ messageFrom: "NOBODY", connectFrom: "NOBODY", showContact: "CONNECTED" });
    expect(await screen.findByLabelText("Who can start a conversation with you")).toBeTruthy();
    // The closed select is the visible state; its option list repeats the same
    // words in a hidden native select, so assert on the trigger, not on text.
    const trigger = await screen.findByRole("button", { name: /Who can start a conversation with you/ });
    expect(trigger.textContent).toContain("Nobody");
  });

  it("offers no control after a failed read and writes nothing from a guess", async () => {
    mocks.fetchRules.mockRejectedValue(new Error("offline"));
    render(<MemoryRouter><MessagingPrivacy /></MemoryRouter>);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/could not load your contact rules/i);
    expect(screen.queryByLabelText("Who can start a conversation with you")).toBeNull();
    expect(mocks.saveRules).not.toHaveBeenCalled();

    // Reload is the only way forward, and it succeeds.
    mocks.fetchRules.mockResolvedValue({ ...RULES });
    fireEvent.click(screen.getByRole("button", { name: /reload contact rules/i }));
    expect(await screen.findByLabelText("Who can start a conversation with you")).toBeTruthy();
  });

  it("starts a switched account from its own row, not the previous one", async () => {
    mocks.fetchRules.mockResolvedValue({ messageFrom: "NOBODY", connectFrom: "NOBODY", showContact: "CONNECTED" });
    const view = render(<MemoryRouter><MessagingPrivacy /></MemoryRouter>);
    const trigger = await screen.findByRole("button", { name: /Who can start a conversation with you/ });
    expect(trigger.textContent).toContain("Nobody");

    // The parent keys the session by account id, so a switch remounts the page.
    mocks.user = { id: "other-reader" };
    mocks.fetchRules.mockResolvedValue({ ...RULES });
    view.rerender(<MemoryRouter><MessagingPrivacy /></MemoryRouter>);

    // The trigger is the visible value; the hidden option rows keep every label.
    await waitFor(() => expect(
      screen.getByRole("button", { name: /Who can start a conversation with you/ }).textContent,
    ).toContain("Anyone"));
    expect(screen.getByRole("button", { name: /Who can start a conversation with you/ }).textContent)
      .not.toContain("Nobody");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
