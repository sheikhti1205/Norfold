// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, act } from "@testing-library/react";
import { MemoryRouter } from "react-router";

const mocks = vi.hoisted(() => ({
  backup: {
    promptDecision: vi.fn(),
    status: vi.fn(),
    subscribe: vi.fn(),
    connect: vi.fn(),
    dismissPrompt: vi.fn(),
    inventoryKey: vi.fn(),
    admission: vi.fn(),
  },
  announce: vi.fn(),
  listeners: new Set<() => void>(),
}));

vi.mock("../services/messaging/backupRuntime", () => ({ driveBackup: () => mocks.backup }));
vi.mock("./LiveRegion", () => ({ announce: mocks.announce }));

import { BackupPrompt, BACKUP_PROMPT_DONE_MS } from "./BackupPrompt";
import { DriveAuthError } from "../services/messaging/driveAuth";

afterEach(cleanup);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listeners.clear();
  mocks.backup.promptDecision.mockReturnValue("show");
  mocks.backup.status.mockReturnValue({ kind: "off", enabled: false });
  mocks.backup.subscribe.mockImplementation((listener: () => void) => {
    mocks.listeners.add(listener); return () => mocks.listeners.delete(listener);
  });
  mocks.backup.connect.mockResolvedValue({ kind: "committed", lastUploadAt: 1, snapshotRevision: 1 });
  mocks.backup.dismissPrompt.mockReturnValue(true);
  mocks.backup.inventoryKey.mockReturnValue("account-a:session-a:drive-0");
  mocks.backup.admission.mockReturnValue(null);
});

function renderPrompt(sequences = 4) {
  return render(<MemoryRouter><BackupPrompt sequences={sequences} /></MemoryRouter>);
}

describe("the one backup prompt", () => {
  it("stays out of the way until a decision is actually due", () => {
    mocks.backup.promptDecision.mockReturnValue(null);
    renderPrompt(0);
    expect(screen.queryByText("Back up your chats")).toBeNull();
  });

  it("explains what is stored, where, and that the accounts can differ", () => {
    renderPrompt();
    expect(screen.getByText("Back up your chats")).toBeTruthy();
    expect(screen.getByText(/encrypted copy of your chats, photos and files/i)).toBeTruthy();
    expect(screen.getByText(/stored in Google Drive/i)).toBeTruthy();
    expect(screen.getByText(/your Norfold account holds the key/i)).toBeTruthy();
    expect(screen.getByText(/can be different from your Norfold sign-in/i)).toBeTruthy();
    // The backend re-issues the key, so "only your account can open them" is
    // false and must not come back.
    expect(screen.queryByText(/Only your account can open them/)).toBeNull();
    expect(screen.getByRole("button", { name: "Connect Google Drive" })).toBeTruthy();
  });

  it("remembers 'Not now' and gets out of the way", () => {
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(mocks.backup.dismissPrompt).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Back up your chats")).toBeNull();
  });

  it("keeps the prompt visible when 'Not now' could not be saved, and says it will return", () => {
    mocks.backup.dismissPrompt.mockReturnValue(false);
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.getByText("Back up your chats")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("will appear again");
  });

  it("shows the real first-pass stage while consent and upload are still running", () => {
    mocks.backup.status.mockReturnValue({ kind: "running", operation: "connect", stage: "authorization", enabled: true });
    mocks.backup.connect.mockReturnValue(new Promise(() => undefined));
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect(screen.getByRole("status").textContent).toBe("Waiting for Google Drive permission…");
    expect(screen.getByRole("progressbar").getAttribute("aria-label")).toBe("First backup");
  });

  it("shows a real compact completion, announces it once, then leaves", async () => {
    vi.useFakeTimers();
    try {
      renderPrompt();
      fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
      await act(async () => { await Promise.resolve(); });
      expect(mocks.backup.connect).toHaveBeenCalledTimes(1);
      expect(mocks.announce).toHaveBeenCalledTimes(1);
      expect(mocks.announce).toHaveBeenCalledWith(
        "Backup complete. Your chats and photos are saved in your Google Drive.");
      expect(screen.getByText("Backup complete")).toBeTruthy();
      expect(screen.getByText(/saved in your Google Drive/)).toBeTruthy();
      await act(async () => { vi.advanceTimersByTime(BACKUP_PROMPT_DONE_MS); });
      expect(screen.queryByText("Back up your chats")).toBeNull();
      expect(screen.queryByText("Backup complete")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not hide or complete the card when the message count changes mid-connect", async () => {
    mocks.backup.status.mockReturnValue({ kind: "running", operation: "connect", stage: "authorization", enabled: true });
    let finish!: (value: unknown) => void;
    mocks.backup.connect.mockReturnValue(new Promise(done => { finish = done; }));
    const view = renderPrompt(4);
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect(screen.getByRole("status").textContent).toBe("Waiting for Google Drive permission…");

    view.rerender(<MemoryRouter><BackupPrompt sequences={9} /></MemoryRouter>);
    expect(screen.getByText("Back up your chats")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Waiting for Google Drive permission…");

    await act(async () => {
      finish({ kind: "committed", lastUploadAt: 1, snapshotRevision: 1 });
      await Promise.resolve();
    });
    expect(screen.getByText("Backup complete")).toBeTruthy();
  });

  it("keeps a first-run status line from the click, before the service publishes", () => {
    mocks.backup.status.mockReturnValue({ kind: "off", enabled: false });
    mocks.backup.connect.mockReturnValue(new Promise(() => undefined));
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect(screen.getByRole("status").textContent).toBe("Getting ready to back up…");
  });

  it("distinguishes a cancelled consent from an unreachable Google", async () => {
    mocks.backup.connect.mockResolvedValueOnce({ kind: "needs-connection", auth: "denied" });
    const first = renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect((await screen.findByRole("alert")).textContent).toContain("wasn't granted");
    first.unmount();

    mocks.backup.connect.mockResolvedValueOnce({ kind: "needs-connection", auth: "failed" });
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect((await screen.findByRole("alert")).textContent).toContain("couldn't be reached");
  });

  it("keeps the first-pass card through the Drive generation its own consent adopted", async () => {
    let key = "account-a:session-a:drive-0";
    let live = false;
    let finish!: (value: unknown) => void;
    mocks.backup.inventoryKey.mockImplementation(() => key);
    mocks.backup.admission.mockImplementation(() => (
      live ? { id: 31, kind: "connect" as const, key } : null
    ));
    mocks.backup.connect.mockImplementation(() => {
      live = true;
      return new Promise(done => { finish = done; });
    });
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect(screen.getByRole("status").textContent).toBe("Getting ready to back up…");

    // authorize() bumps the generation synchronously, the service adopts it and
    // publishes the still-running pass before consent resolves.
    key = "account-a:session-a:drive-1";
    mocks.backup.status.mockReturnValue({ kind: "running", operation: "connect", stage: "chunks", enabled: true });
    act(() => { for (const listener of mocks.listeners) listener(); });
    expect(screen.getByRole("status").textContent).toBe("Encrypting and uploading your chats…");
    expect(screen.getByText("Back up your chats")).toBeTruthy();

    live = false;
    await act(async () => {
      finish({ kind: "committed", lastUploadAt: 1, snapshotRevision: 1 });
      await Promise.resolve();
    });
    expect(screen.getByText("Backup complete")).toBeTruthy();
    expect(mocks.announce).toHaveBeenCalledTimes(1);
  });

  it("drops a completion that arrives for another account", async () => {
    let finish!: (value: unknown) => void;
    mocks.backup.connect.mockReturnValue(new Promise(done => { finish = done; }));
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    mocks.backup.inventoryKey.mockReturnValue("account-b:session-b:drive-0");
    await act(async () => {
      finish({ kind: "committed", lastUploadAt: 1, snapshotRevision: 1 });
      await Promise.resolve();
    });
    expect(mocks.announce).not.toHaveBeenCalled();
    expect(screen.queryByText("Backup complete")).toBeNull();
  });

  it("drops a queued completion after the active backup context disappears", async () => {
    let finish!: (value: unknown) => void;
    mocks.backup.connect.mockReturnValue(new Promise(done => { finish = done; }));
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));

    mocks.backup.inventoryKey.mockReturnValue(null);
    mocks.backup.promptDecision.mockReturnValue(null);
    act(() => { for (const listener of mocks.listeners) listener(); });
    await act(async () => {
      finish({ kind: "committed", lastUploadAt: 1, snapshotRevision: 1 });
    });

    expect(mocks.announce).not.toHaveBeenCalled();
    expect(screen.queryByText("Backup complete")).toBeNull();
  });

  it("keeps the prompt and reports honestly when the first pass does not commit", async () => {
    mocks.backup.connect.mockResolvedValue({ kind: "failed", reason: "offline" });
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect((await screen.findByRole("alert")).textContent).toContain("didn't finish");
    expect(mocks.announce).not.toHaveBeenCalled();
    expect(screen.getByText("Back up your chats")).toBeTruthy();
  });

  it("distinguishes a post-consent upload failure from a refused connection", async () => {
    mocks.backup.connect.mockResolvedValue({ kind: "failed", reason: "provider" });
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Google Drive is connected");
    expect(screen.queryByText(/Check your connection/)).toBeNull();
  });

  it("pairs an account-key failure with a Norfold sign-in, not a Drive reconnect", async () => {
    mocks.backup.connect.mockResolvedValue({ kind: "failed", reason: "account" });
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect((await screen.findByRole("alert")).textContent)
      .toBe("This device can't use the backup key. Sign in again, then try backup.");
    expect(screen.queryByText(/Google Drive is connected/)).toBeNull();
  });

  it("keeps the prompt and shows the human reason when Drive is declined", async () => {
    mocks.backup.connect.mockRejectedValueOnce(new DriveAuthError("denied"));
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect((await screen.findByRole("alert")).textContent)
      .toBe("Google Drive access was not granted.");
    expect(screen.getByText("Back up your chats")).toBeTruthy();
    expect(mocks.backup.dismissPrompt).not.toHaveBeenCalled();
    expect(mocks.announce).not.toHaveBeenCalled();
  });

  it("uses plain language for an unexpected failure", async () => {
    mocks.backup.connect.mockRejectedValueOnce(new Error("boom"));
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Connect Google Drive" }));
    expect((await screen.findByRole("alert")).textContent)
      .toBe("Google Drive could not be connected. Try again.");
  });

  it("offers the settings surface as a quiet escape hatch", () => {
    renderPrompt();
    expect(screen.getByRole("link", { name: "Backup settings" }).getAttribute("href"))
      .toBe("/settings/backup");
  });
});
