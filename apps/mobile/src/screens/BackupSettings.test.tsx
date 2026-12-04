// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type { BackupInventoryEntry, BackupUsage } from "../services/messaging/backupDrive";

const mocks = vi.hoisted(() => ({
  backup: {
    subscribe: vi.fn(),
    status: vi.fn(), promptDecision: vi.fn(), connect: vi.fn(), disable: vi.fn(),
    forget: vi.fn(), markDirty: vi.fn(), uploadNow: vi.fn(), restore: vi.fn(), tick: vi.fn(),
    inspect: vi.fn(), inventoryKey: vi.fn(), admission: vi.fn(),
  },
  rotate: vi.fn(),
  refresh: vi.fn(),
  listeners: new Set<() => void>(),
  accountId: "00000000-0000-4000-9a01-000000000001",
  deviceId: "00000000-0000-4000-9a01-0000000000aa",
  authSessionId: "synthetic-session-a",
  driveGeneration: 0,
}));

// `webInstallationId` labels the current device in the stats, so the mock must
// answer it; the real runtime owns that identity.
vi.mock("../services/messaging/backupRuntime", () => ({ driveBackup: () => mocks.backup, startDriveBackup: () => () => undefined }));
vi.mock("../services/messaging/backupKey", () => ({ rotateBackupKey: mocks.rotate }));
vi.mock("../services/messaging/runtime", () => ({
  refreshMessaging: mocks.refresh,
  webInstallationId: () => mocks.deviceId,
}));
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: mocks.accountId }, authSessionId: mocks.authSessionId }) }));

import { BackupSettings, describeBackupTime } from "./BackupSettings";

const NOW = 1_760_000_000_000;
const ACCOUNT = "00000000-0000-4000-9a01-000000000001";
const DEVICE = "00000000-0000-4000-9a01-0000000000aa";
const OTHER_DEVICE = "00000000-0000-4000-9a01-0000000000bb";
const UP_TO_DATE = { kind: "up-to-date" as const, lastUploadAt: NOW, enabled: true };
const COMMITTED = { kind: "committed" as const, lastUploadAt: NOW, snapshotRevision: 1 };
const OFF = { kind: "off" as const, enabled: false };
const WAITING = { kind: "waiting" as const, nextAttemptAt: NOW, enabled: true };

/** One real manifest summary, with its object name derived like the service. */
function backup(deviceId: string, ageHours: number, overrides: Partial<BackupInventoryEntry> = {}): BackupInventoryEntry {
  return {
    name: `norfold.${ACCOUNT}.manifest.${deviceId}.v2.bin`,
    deviceId,
    version: 3,
    exportedAt: NOW - ageHours * 60 * 60_000,
    conversations: 2,
    messages: 12,
    attachments: 3,
    removedMessages: 1,
    bytes: 4096,
    complete: true,
    readable: true,
    ...overrides,
  };
}
const BACKUP = backup(DEVICE, 0.0167);

function listBackups(entries: BackupInventoryEntry[] = [],
  usage: BackupUsage = { objects: entries.length, bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0), complete: true }) {
  mocks.backup.inspect.mockResolvedValue({ kind: "listed", backups: entries, readAt: NOW, usage });
}

/** Expand the newest row, which is where its stats and restore action live. */
async function openNewestBackup() {
  fireEvent.click(await screen.findByRole("button", { name: /Most recent backup/ }));
}

afterEach(cleanup);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.accountId = ACCOUNT;
  mocks.deviceId = DEVICE;
  mocks.authSessionId = "synthetic-session-a";
  mocks.driveGeneration = 0;
  mocks.listeners.clear();
  mocks.backup.subscribe.mockImplementation((listener: () => void) => {
    mocks.listeners.add(listener); return () => mocks.listeners.delete(listener);
  });
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  mocks.backup.status.mockReturnValue(OFF);
  mocks.backup.inventoryKey.mockImplementation(() =>
    `${mocks.accountId}:${mocks.authSessionId}:${mocks.driveGeneration}`);
  mocks.backup.admission.mockReturnValue(null);
  mocks.backup.disable.mockReturnValue(true);
  mocks.backup.connect.mockResolvedValue(COMMITTED);
  mocks.backup.uploadNow.mockResolvedValue(COMMITTED);
  mocks.backup.restore.mockResolvedValue({ kind: "restored", messages: 3, manifest: {} });
  listBackups();
  mocks.rotate.mockResolvedValue({ accountId: "a", generation: "b", keyHex: "c", createdAt: 1 });
  mocks.refresh.mockResolvedValue(undefined);
});

function renderScreen() {
  return render(<MemoryRouter><BackupSettings /></MemoryRouter>);
}

describe("the backup settings surface", () => {
  it("explains how to resolve the device backup limit", async () => {
    mocks.backup.status.mockReturnValue({ kind: "attention", lastError: "device-limit", enabled: true });
    mocks.backup.uploadNow.mockResolvedValue({ kind: "failed", reason: "device-limit" });
    renderScreen();
    const copy = "The device backup limit has been reached. Contact support for help.";
    expect(screen.getByText(copy)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
    expect((await screen.findByTestId("backup-error")).textContent).toBe(copy);
  });

  it("names a Drive rejection without blaming the connection", async () => {
    mocks.backup.status.mockReturnValue(WAITING);
    mocks.backup.uploadNow.mockResolvedValue({ kind: "failed", reason: "provider" });
    renderScreen();
    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
    expect((await screen.findByTestId("backup-error")).textContent).toContain("Google Drive rejected");
    expect(screen.queryByText(/Check your connection/)).toBeNull();
  });

  it("keeps fixed-label failure details behind a closed diagnostics disclosure", () => {
    mocks.backup.status.mockReturnValue({ kind: "attention", lastError: "provider", enabled: true,
      diagnostic: { stage: "drive-list", cause: "invalid" } });
    renderScreen();
    const disclosure = screen.getByText("Backup diagnostics").closest("details")!;
    expect(disclosure).toBeTruthy();
    expect(disclosure.open).toBe(false);
    expect(disclosure.textContent).toContain("drive-list / invalid");
  });

  it("shows a fixed internal failure code inside the diagnostics disclosure", () => {
    mocks.backup.status.mockReturnValue({ kind: "attention", lastError: "integrity", enabled: true,
      diagnostic: { stage: "history-merge", cause: "integrity", detail: "backup: identity conflict" } });
    renderScreen();
    const disclosure = screen.getByText("Backup diagnostics").closest("details")!;
    expect(disclosure.textContent).toContain("history-merge / integrity");
    expect(disclosure.textContent).toContain("Internal code: backup: identity conflict");
  });

  it("keeps disconnect as a named destructive row, never an icon-only control", () => {
    mocks.backup.status.mockReturnValue(WAITING);
    renderScreen();
    const disconnect = screen.getByRole("button", { name: "Disconnect Google Drive" });
    expect(disconnect.getAttribute("data-destructive")).toBe("true");
    expect(disconnect.textContent).toContain("Existing backups stay in your Drive.");
    expect(disconnect.querySelector("svg")).toBeTruthy();
  });

  it.each(["account", "session"])("drops late restore notices and HEAD work after %s changes", async change => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP]);
    let resolve!: (value: unknown) => void;
    mocks.backup.restore.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const view = renderScreen();
    await openNewestBackup();
    fireEvent.click(screen.getByRole("button", { name: "Restore this backup" }));
    if (change === "account") mocks.accountId = "00000000-0000-4000-9a01-000000000002";
    else mocks.authSessionId = "synthetic-session-b";
    view.rerender(<MemoryRouter><BackupSettings /></MemoryRouter>);
    await act(async () => { resolve({ kind: "restored", messages: 3, manifest: {} }); });
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(screen.queryByTestId("backup-notice")).toBeNull();
  });

  it("never paints the previous account's inventory while the new account loads", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP]);
    const view = renderScreen();
    await screen.findByRole("button", { name: /Most recent backup/ });

    mocks.accountId = "00000000-0000-4000-9a01-000000000002";
    mocks.backup.inspect.mockReturnValue(new Promise(() => undefined));
    view.rerender(<MemoryRouter><BackupSettings /></MemoryRouter>);

    expect(screen.getByText("Checking your backups…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Most recent backup/ })).toBeNull();
  });

  it("offers a connection when backup is off", () => {
    renderScreen();
    expect(screen.getByText("Google Drive backup")).toBeTruthy();
    expect(screen.getByText("Off")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect Google Drive" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore this backup" })).toBeNull();
  });

  it("says plainly when the build cannot connect, without a dead button", () => {
    mocks.backup.status.mockReturnValue({ kind: "unavailable", reason: "native", enabled: false });
    renderScreen();
    expect(screen.getByText("Not available")).toBeTruthy();
    expect(screen.getByText(/can't reach Google Drive/)).toBeTruthy();
    // Never claim the Android app lacks the feature: it has it natively now, and
    // this state is the build/device that cannot reach Google at all.
    expect(screen.queryByText(/in the Android app yet/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Connect Google Drive/ })).toBeNull();
  });

  it("connects and reports that backup is on", async () => {
    mocks.backup.connect.mockImplementation(async () => {
      mocks.backup.status.mockReturnValue(UP_TO_DATE);
      return COMMITTED;
    });
    renderScreen();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    await waitFor(() => expect(mocks.backup.connect).toHaveBeenCalledTimes(1));
    expect((await screen.findByTestId("backup-notice")).textContent)
      .toBe("Backup is on. Your chats are saved to your Google Drive.");
    expect(screen.getByText("Up to date")).toBeTruthy();
    expect(screen.getByText("Last backed up just now.")).toBeTruthy();
  });

  it("shows the human reason when Google access is declined", async () => {
    mocks.backup.connect.mockResolvedValueOnce({ kind: "needs-connection", enabled: false });
    renderScreen();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect((await screen.findByTestId("backup-error")).textContent)
      .toBe("Reconnect Google Drive, then try again.");
    expect(screen.queryByTestId("backup-notice")).toBeNull();
  });

  it("updates a mounted screen when a background pass loses its connection", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE); renderScreen();
    act(() => {
      mocks.backup.status.mockReturnValue({ kind: "needs-connection", enabled: true });
      for (const listener of mocks.listeners) listener();
    });
    expect(await screen.findByRole("button", { name: "Reconnect Google Drive" })).toBeTruthy();
    expect(screen.queryByText("Up to date")).toBeNull();
  });

  it("does not promise the first backup will finish after a failed connect pass", async () => {
    mocks.backup.connect.mockResolvedValue({ kind: "failed", reason: "offline" }); renderScreen();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect((await screen.findByTestId("backup-error")).textContent).toContain("didn't finish");
    expect(screen.queryByTestId("backup-notice")).toBeNull();
  });

  it("does not claim restored chat caught up when HEAD reconciliation fails", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP]);
    mocks.refresh.mockRejectedValueOnce(new Error("synthetic HEAD offline")); renderScreen();
    await openNewestBackup();
    fireEvent.click(screen.getByRole("button", { name: "Restore this backup" }));
    expect((await screen.findByTestId("backup-error")).textContent).toContain("catch up");
    expect(screen.queryByTestId("backup-notice")).toBeNull();
  });

  it("shows a removed installation's message instead of a retry loop", async () => {
    mocks.backup.connect.mockResolvedValueOnce({ kind: "failed", reason: "account" });
    renderScreen();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect((await screen.findByTestId("backup-error")).textContent)
      .toBe("This device can't use the backup key. Sign in again; if this device was removed, add it again.");
    expect(screen.queryByText(/Check your connection/)).toBeNull();
  });

  it("backs up on demand and restores the chosen installation", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP]);
    renderScreen();
    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
    await waitFor(() => expect(mocks.backup.uploadNow).toHaveBeenCalledTimes(1));
    expect((await screen.findByTestId("backup-notice")).textContent).toBe("Your chats are backed up.");

    await openNewestBackup();
    fireEvent.click(screen.getByRole("button", { name: "Restore this backup" }));
    await waitFor(() => expect(mocks.backup.restore).toHaveBeenCalledWith(DEVICE));
    expect((await screen.findByTestId("backup-notice")).textContent)
      .toBe("Restored 3 messages. Chat is catching up.");
    expect(mocks.refresh).toHaveBeenCalledWith(ACCOUNT);
  });

  it("turns automatic backup off without disconnecting Drive", () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    renderScreen();
    fireEvent.click(screen.getByRole("switch", { name: "Back up automatically" }));
    expect(mocks.backup.disable).toHaveBeenCalledTimes(1);
    expect(mocks.backup.forget).not.toHaveBeenCalled();
    expect(screen.getByTestId("backup-notice").textContent).toBe("Automatic backup is off.");
  });

  it("does not announce off after failed durable opt-out and explains the session-only pause", () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    mocks.backup.disable.mockImplementationOnce(() => {
      mocks.backup.status.mockReturnValue({ kind: "attention", lastError: "storage", enabled: true, optOutPending: true });
      return false;
    });
    renderScreen();
    fireEvent.click(screen.getByRole("switch", { name: "Back up automatically" }));
    expect(screen.queryByTestId("backup-notice")).toBeNull();
    expect(screen.getByText(/Automatic backup is paused on this device/)).toBeTruthy();
    expect(screen.getByTestId("backup-error").textContent).toContain("before reopening");
    expect(screen.getByRole("switch", { name: "Back up automatically" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("button", { name: "Back up now" })).toBeNull();
  });

  it("disconnects only after an explicit second confirmation", () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    renderScreen();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Google Drive" }));
    expect(mocks.backup.forget).not.toHaveBeenCalled();
    expect(screen.getByText(/Automatic backup stops/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(mocks.backup.forget).toHaveBeenCalledTimes(1);
  });

  it("does not offer a consumer key replacement that would orphan backups", () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    renderScreen();
    expect(screen.queryByRole("button", { name: /Replace backup key/ })).toBeNull();
    expect(screen.queryByText(/Older backups can no longer be opened/)).toBeNull();
    expect(mocks.rotate).not.toHaveBeenCalled();
  });

  it("pauses instead of offering controls that cannot work on an unreadable backup", () => {
    mocks.backup.status.mockReturnValue({ kind: "attention", lastError: "integrity", enabled: true });
    renderScreen();
    expect(screen.getByText(/Backup is paused so the copy already in your Drive stays intact/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Back up now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore this backup" })).toBeNull();
    // Disabling and disconnecting must stay possible.
    expect(screen.getByRole("switch", { name: "Back up automatically" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect Google Drive" })).toBeTruthy();
  });

  it("keeps the switch on when the opt-out could not be saved", () => {
    // The durable policy is still enabled after a denied write: claiming "off"
    // here would hide the upload that resumes on the next launch.
    mocks.backup.status.mockReturnValue({ kind: "attention", lastError: "storage", enabled: true });
    renderScreen();
    const toggle = screen.getByRole("switch", { name: "Back up automatically" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/Check available storage/)).toBeTruthy();
  });

  it("keeps the switch on when reconnect is required", () => {
    mocks.backup.status.mockReturnValue({ kind: "attention", lastError: "auth", enabled: true });
    renderScreen();
    expect(screen.getByRole("button", { name: "Reconnect Google Drive" })).toBeTruthy();
    // Nothing is uploading right now, so no switch or restore is offered.
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore this backup" })).toBeNull();
  });

  it("describes recency without exact timestamps", () => {
    expect(describeBackupTime(NOW, NOW)).toBe("just now");
    expect(describeBackupTime(NOW - 5 * 60_000, NOW)).toBe("5 minutes ago");
    expect(describeBackupTime(NOW - 60 * 60_000, NOW)).toBe("1 hour ago");
    expect(describeBackupTime(NOW - 3 * 60 * 60_000, NOW)).toBe("3 hours ago");
    expect(describeBackupTime(NOW - 25 * 60 * 60_000, NOW)).toBe("yesterday");
    expect(describeBackupTime(NOW - 4 * 24 * 60 * 60_000, NOW)).toBe("4 days ago");
    expect(describeBackupTime(NOW + 60_000, NOW)).toBe("just now");
  });

  it("waits rather than claiming a pass it has not run", () => {
    mocks.backup.status.mockReturnValue(WAITING);
    renderScreen();
    expect(screen.getByText("On")).toBeTruthy();
    expect(screen.getByText(/Changes are backed up while Norfold is open/)).toBeTruthy();
  });

  it("shows the live stage and the previous success while a pass runs", async () => {
    mocks.backup.status.mockReturnValue({ kind: "running", operation: "upload", stage: "chunks",
      uploadedBytes: 2048, lastUploadAt: NOW, enabled: true });
    listBackups([BACKUP], { objects: 5, bytes: 9216, complete: true });
    renderScreen();
    expect(screen.getByText(/Encrypting and uploading your chats…/)).toBeTruthy();
    expect(screen.getByText(/2 KB uploaded/)).toBeTruthy();
    expect(screen.getByTestId("backup-progress")).toBeTruthy();
    const last = screen.getByText("Last successful backup");
    await waitFor(() => expect(last.nextElementSibling?.textContent).toContain("12 messages"));
    expect(last.nextElementSibling?.textContent).toContain("4 KB unencrypted");
    expect(last.nextElementSibling?.textContent).not.toBe("Unknown");
    expect(screen.getByRole("button", { name: /Most recent backup/ })).toBeTruthy();
  });

  it("sends an account-key problem to sign-in, never to a Drive reconnect", () => {
    mocks.backup.status.mockReturnValue({ kind: "attention", lastError: "account", enabled: true });
    renderScreen();
    expect(screen.queryByRole("button", { name: "Reconnect Google Drive" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Connect Google Drive" })).toBeNull();
    expect(screen.getByText(/Sign in again on this device/)).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("reports the measured stored total, not a sum of manifest sizes", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP], { objects: 6, bytes: 2048, complete: true });
    renderScreen();
    const term = screen.getByText("Drive space used by Norfold backups");
    await waitFor(() => expect(term.nextElementSibling?.textContent).toBe("2 KB"));
    expect(screen.getByText(/not your whole Drive/)).toBeTruthy();
  });

  it("marks an incomplete stored total partial instead of inventing a number", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP], { objects: 2, bytes: 4096, complete: false });
    renderScreen();
    expect(await screen.findByText("At least 4 KB")).toBeTruthy();
    expect(screen.getByText(/partial total/)).toBeTruthy();
  });
});

describe("the stored backup list", () => {
  it("lists the four most recent backups and says how many it is not showing", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([
      backup(DEVICE, 0), backup(OTHER_DEVICE, 1), backup(OTHER_DEVICE, 2),
      backup(OTHER_DEVICE, 3), backup(OTHER_DEVICE, 4),
    ]);
    const view = renderScreen();
    await screen.findByRole("button", { name: /Most recent backup/ });
    expect(view.container.querySelectorAll(".fb-backup-row")).toHaveLength(4);
    expect(screen.getAllByRole("button", { name: /Earlier backup/ })).toHaveLength(3);
    expect(screen.getByText("Showing the 4 most recent of 5 backups.")).toBeTruthy();
  });

  it("shows the real manifest statistics when a backup is expanded", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP]);
    renderScreen();
    await openNewestBackup();
    const stats = screen.getByText("Backed up").closest("dl")!;
    // Every stat comes from the manifest, including the size of its chunks.
    for (const term of ["Backed up", "Device", "Conversations", "Messages", "Photos & files", "Removed messages", "Size"]) {
      expect(stats.textContent).toContain(term);
    }
    expect(stats.textContent).toContain("This device");
    expect(stats.textContent).toContain("4 KB");
    expect(stats.textContent).toContain("12");
    // Chat preferences are not part of the format; the screen says so instead
    // of inventing a preferences statistic.
    expect(stats.textContent).not.toContain("Preferences");
    expect(screen.getByText(/Chat preferences stay in Chat and are not part of a backup/)).toBeTruthy();
  });

  it("restores exactly the installation whose backup was chosen", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    const older = backup(OTHER_DEVICE, 2);
    listBackups([BACKUP, older]);
    renderScreen();
    await screen.findByRole("button", { name: /Most recent backup/ });
    fireEvent.click(screen.getAllByRole("button", { name: /Earlier backup/ })[0]!);
    expect(screen.getByText("Another device")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Restore this backup" }));
    await waitFor(() => expect(mocks.backup.restore).toHaveBeenCalledWith(OTHER_DEVICE));
    expect(mocks.backup.restore).not.toHaveBeenCalledWith(DEVICE);
  });

  it("asks for the whole backup when a legacy manifest has no installation", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([backup(OTHER_DEVICE, 0, { version: 1 })]);
    renderScreen();
    await openNewestBackup();
    fireEvent.click(screen.getByRole("button", { name: "Restore this backup" }));
    await waitFor(() => expect(mocks.backup.restore).toHaveBeenCalledWith(undefined));
  });

  it("refuses to offer a restore for a backup that cannot be opened safely", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([
      backup(DEVICE, 0, { complete: false }),
      backup(OTHER_DEVICE, 1, { readable: false }),
    ]);
    renderScreen();
    await openNewestBackup();
    expect(screen.getByText(/Some parts of this backup are missing from Drive/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: /Earlier backup/ })[0]!);
    expect(screen.getByText(/Norfold can't open it/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore this backup" })).toBeNull();
  });

  it("says there are no backups yet without inventing one", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups();
    renderScreen();
    expect(await screen.findByText("No backups yet")).toBeTruthy();
    expect(document.querySelectorAll(".fb-backup-row")).toHaveLength(0);
  });

  it("reports an unreadable inventory instead of claiming the list is empty", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    mocks.backup.inspect.mockResolvedValue({ kind: "failed" });
    renderScreen();
    expect(await screen.findByText("Backups unavailable")).toBeTruthy();
    expect(screen.getByText("Your backups couldn't be read right now.")).toBeTruthy();
    expect(screen.queryByText("No backups yet")).toBeNull();
  });

  it("does not ask for a connection in a build that cannot make one", async () => {
    mocks.backup.status.mockReturnValue({ kind: "unavailable", reason: "unconfigured", enabled: false });
    mocks.backup.inspect.mockResolvedValue({ kind: "unavailable" });
    renderScreen();
    expect(await screen.findByText(/isn't configured in this build/)).toBeTruthy();
    expect(screen.queryByText("Connect Google Drive to see your backups.")).toBeNull();
  });

  it("shows an admitted pass as checking, never as a missing connection", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    mocks.backup.inspect.mockResolvedValue({ kind: "busy" });
    renderScreen();
    expect(await screen.findByText("Checking your backups…")).toBeTruthy();
    expect(screen.queryByText("Backups unavailable")).toBeNull();
    expect(screen.queryByText("Connect Google Drive to see your backups.")).toBeNull();
  });

  it("never offers a reconnect beside a pass that is already running", () => {
    mocks.backup.status.mockReturnValue({ kind: "running", operation: "upload", stage: "chunks", enabled: true });
    mocks.backup.inspect.mockResolvedValue({ kind: "busy" });
    renderScreen();
    expect(screen.queryByRole("button", { name: /Reconnect Google Drive/ })).toBeNull();
    expect(screen.queryByText("Connect Google Drive to see your backups.")).toBeNull();
    expect(screen.getByText("In progress")).toBeTruthy();
    expect(screen.getByText(/Encrypting and uploading your chats…/)).toBeTruthy();
  });

  it("does not carry the previous session's backups into the next one", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP]);
    const view = renderScreen();
    await screen.findByRole("button", { name: /Most recent backup/ });

    mocks.authSessionId = "synthetic-session-b";
    listBackups();
    view.rerender(<MemoryRouter><BackupSettings /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByRole("button", { name: /Most recent backup/ })).toBeNull());
    expect(await screen.findByText("No backups yet")).toBeTruthy();
  });

  it("keeps the saved list through a pass and refreshes it after the pass commits", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP]);
    renderScreen();
    await screen.findByRole("button", { name: /Most recent backup/ });

    // A pass started elsewhere owns the folder; a refused inspection must not
    // replace the listed backup with a connection prompt.
    mocks.backup.inspect.mockResolvedValue({ kind: "busy" });
    act(() => {
      mocks.backup.status.mockReturnValue({ kind: "running", operation: "upload", stage: "chunks", lastUploadAt: NOW, enabled: true });
      for (const listener of mocks.listeners) listener();
    });
    expect(screen.getByRole("button", { name: /Most recent backup/ })).toBeTruthy();

    // Committing refreshes the list even though this screen did not start it.
    listBackups([BACKUP, backup(OTHER_DEVICE, 1)]);
    await act(async () => {
      mocks.backup.status.mockReturnValue(UP_TO_DATE);
      for (const listener of mocks.listeners) listener();
    });
    await waitFor(() => expect(screen.getAllByRole("button", { name: /Earlier backup/ })).toHaveLength(1));
  });

  it("leaves the checking state when a read fails without a same-context list", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    let resolve!: (value: unknown) => void;
    mocks.backup.inspect.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    renderScreen();
    expect(await screen.findByText("Checking your backups…")).toBeTruthy();
    await act(async () => { resolve({ kind: "failed" }); });
    expect(await screen.findByText("Backups unavailable")).toBeTruthy();
    expect(screen.getByText("Your backups couldn't be read right now.")).toBeTruthy();
  });

  it("discards a read that resolves for a previous Drive connection", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    let stale!: (value: unknown) => void;
    mocks.backup.inspect
      .mockReturnValueOnce(new Promise(done => { stale = done; }))
      .mockResolvedValueOnce({ kind: "listed", backups: [BACKUP], readAt: NOW,
        usage: { objects: 1, bytes: 2048, complete: true } });
    renderScreen();

    // A new Drive connection owns the next listing.
    mocks.driveGeneration = 1;
    act(() => { for (const listener of mocks.listeners) listener(); });
    expect(await screen.findByRole("button", { name: /Most recent backup/ })).toBeTruthy();

    // The superseded read must not replace the new connection's list.
    await act(async () => {
      stale({ kind: "listed", backups: [backup(OTHER_DEVICE, 5)], readAt: NOW,
        usage: { objects: 1, bytes: 512, complete: true } });
    });
    expect(screen.getAllByRole("button", { name: /Most recent backup/ })).toHaveLength(1);
    expect(screen.queryByText(/5 hours ago/)).toBeNull();
  });

  it("reads once per local pass instead of refreshing twice on settle", async () => {
    const running = { kind: "running" as const, operation: "upload" as const, stage: "chunks" as const, enabled: true };
    let current = UP_TO_DATE as typeof UP_TO_DATE | typeof running;
    mocks.backup.status.mockImplementation(() => current);
    listBackups([BACKUP]);
    renderScreen();
    await screen.findByRole("button", { name: /Most recent backup/ });
    const before = mocks.backup.inspect.mock.calls.length;

    mocks.backup.uploadNow.mockImplementation(async () => {
      current = running;
      for (const listener of mocks.listeners) listener();
      current = UP_TO_DATE;
      for (const listener of mocks.listeners) listener();
      return COMMITTED;
    });
    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
    await screen.findByTestId("backup-notice");
    await waitFor(() => expect(mocks.backup.inspect.mock.calls.length).toBe(before + 1));
    await act(async () => { await Promise.resolve(); });
    expect(mocks.backup.inspect.mock.calls.length).toBe(before + 1);
  });

  it("does not call an incomplete manifest a successful backup", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([backup(DEVICE, 0, { complete: false })]);
    renderScreen();
    const term = screen.getByText("Last successful backup");
    await waitFor(() => expect(term.nextElementSibling?.textContent).toBe("Newest backup is incomplete"));
    expect(term.nextElementSibling?.textContent).not.toContain("KB");
  });

  it("does not mistake an initial failure with no context for a saved list", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    mocks.backup.inventoryKey.mockReturnValue(null);
    mocks.backup.inspect.mockResolvedValue({ kind: "failed" });
    renderScreen();
    // A null key is a real context (no lease); a null sentinel must still mean
    // "never listed" rather than "last good".
    expect(await screen.findByText("Backups unavailable")).toBeTruthy();
    expect(screen.getByText("Your backups couldn't be read right now.")).toBeTruthy();
    expect(screen.queryByText("Checking your backups…")).toBeNull();
  });

  it("refreshes after a pass settles instead of reusing a pre-commit read", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP]);
    renderScreen();
    await screen.findByRole("button", { name: /Most recent backup/ });

    // A Drive change during an admitted pass starts a read that stays pending.
    let stale!: (value: unknown) => void;
    mocks.backup.inspect.mockReturnValueOnce(new Promise(done => { stale = done; }));
    mocks.driveGeneration = 1;
    act(() => { for (const listener of mocks.listeners) listener(); });

    // The pass commits; its settlement must issue a read against the new folder,
    // not coalesce with the pre-commit request.
    listBackups([BACKUP, backup(OTHER_DEVICE, 1)]);
    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));
    expect(await screen.findByRole("button", { name: /Earlier backup/ })).toBeTruthy();

    // The superseded read resolving late cannot replace the newer listing.
    await act(async () => {
      stale({ kind: "listed", backups: [], readAt: NOW, usage: { objects: 0, bytes: 0, complete: true } });
    });
    expect(screen.getByRole("button", { name: /Earlier backup/ })).toBeTruthy();
    expect(screen.queryByText("No backups yet")).toBeNull();
  });

  it("does not let a stale settlement clear a run that replaced it", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP]);
    let first!: (value: unknown) => void;
    let second!: (value: unknown) => void;
    mocks.backup.uploadNow
      .mockReturnValueOnce(new Promise(done => { first = done; }))
      .mockReturnValueOnce(new Promise(done => { second = done; }));
    const view = renderScreen();
    await screen.findByRole("button", { name: /Most recent backup/ });
    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));

    // A new Norfold session replaces the surface while the first action is open.
    mocks.authSessionId = "synthetic-session-b";
    view.rerender(<MemoryRouter><BackupSettings /></MemoryRouter>);
    await waitFor(() => expect(
      (screen.getByRole("button", { name: "Back up now" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));

    // The stale settlement may not render a notice...
    await act(async () => { first({ ...COMMITTED }); await Promise.resolve(); });
    expect(screen.queryByTestId("backup-notice")).toBeNull();
    expect(screen.queryByTestId("backup-error")).toBeNull();

    // ...or clear the replacement run's flag: an external settle in the middle
    // of it must not issue a second pre-commit listing.
    const before = mocks.backup.inspect.mock.calls.length;
    act(() => {
      mocks.backup.status.mockReturnValue({ kind: "running", operation: "upload", stage: "chunks", enabled: true });
      for (const listener of mocks.listeners) listener();
      mocks.backup.status.mockReturnValue(UP_TO_DATE);
      for (const listener of mocks.listeners) listener();
    });
    expect(mocks.backup.inspect.mock.calls.length).toBe(before);

    await act(async () => { second({ ...COMMITTED }); await Promise.resolve(); });
    expect(await screen.findByTestId("backup-notice")).toBeTruthy();
  });

  it("drops a notice for an upload a Drive change superseded", async () => {
    mocks.backup.status.mockReturnValue(UP_TO_DATE);
    listBackups([BACKUP]);
    let finish!: (value: unknown) => void;
    mocks.backup.uploadNow.mockReturnValue(new Promise(done => { finish = done; }));
    renderScreen();
    await screen.findByRole("button", { name: /Most recent backup/ });
    fireEvent.click(screen.getByRole("button", { name: "Back up now" }));

    // The Drive connection is replaced while the pass is still open.
    mocks.driveGeneration = 1;
    listBackups([]);
    act(() => { for (const listener of mocks.listeners) listener(); });

    await act(async () => {
      finish({ kind: "skipped", reason: "superseded" });
      await Promise.resolve();
    });
    expect(screen.queryByTestId("backup-error")).toBeNull();
    expect(screen.queryByTestId("backup-notice")).toBeNull();
    await waitFor(() => expect(
      (screen.getByRole("button", { name: "Back up now" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("keeps a successful connect notice across the generation it adopted", async () => {
    mocks.backup.status.mockReturnValue(OFF);
    listBackups([]);
    let finish!: (value: unknown) => void;
    let live = false;
    mocks.backup.admission.mockImplementation(() => (
      live ? {
        id: 41, kind: "connect" as const,
        key: `${mocks.accountId}:${mocks.authSessionId}:${mocks.driveGeneration}`,
      } : null
    ));
    mocks.backup.connect.mockImplementation(() => {
      live = true;
      return new Promise(done => { finish = done; });
    });
    renderScreen();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));

    // Consent adopts a new Drive generation before the connect resolves.
    mocks.driveGeneration = 1;
    act(() => { for (const listener of mocks.listeners) listener(); });

    live = false;
    await act(async () => {
      finish(COMMITTED);
      await Promise.resolve();
    });
    expect(await screen.findByTestId("backup-notice")).toBeTruthy();
    expect(screen.getByTestId("backup-notice").textContent)
      .toBe("Backup is on. Your chats are saved to your Google Drive.");
    expect(screen.queryByTestId("backup-error")).toBeNull();
  });

  it("drops a connect result when an external Drive connection replaced it", async () => {
    mocks.backup.status.mockReturnValue(OFF);
    listBackups([]);
    let finish!: (value: unknown) => void;
    mocks.backup.admission.mockReturnValue(null);
    mocks.backup.connect.mockReturnValue(new Promise(done => { finish = done; }));
    renderScreen();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));

    // Another connection replaces the one this attempt started. No live
    // admission claims the new generation, so this attempt is superseded.
    mocks.driveGeneration = 1;
    act(() => { for (const listener of mocks.listeners) listener(); });

    await act(async () => {
      finish(COMMITTED);
      await Promise.resolve();
    });
    expect(screen.queryByTestId("backup-notice")).toBeNull();
    expect(screen.queryByTestId("backup-error")).toBeNull();
    await waitFor(() => expect(
      (screen.getByRole("button", { name: "Connect Google Drive" }) as HTMLButtonElement).disabled).toBe(false));
  });
});
