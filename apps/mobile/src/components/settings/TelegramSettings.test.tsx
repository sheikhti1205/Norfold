// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PhoneNumberRow, maskPhone } from "./TelegramSettings";

const mocks = vi.hoisted(() => ({
  account: vi.fn(),
  create: vi.fn(),
  state: vi.fn(),
  unlink: vi.fn(),
  open: vi.fn(),
}));
const auth = vi.hoisted(() => ({ id: "u1", authSessionId: "session-1", emailVerified: true }));

vi.mock("../../services/telegram", () => ({
  getTelegramAccount: mocks.account,
  createTelegramLink: mocks.create,
  getTelegramLinkState: mocks.state,
  unlinkTelegram: mocks.unlink,
  TELEGRAM_BOT_URL: "https://t.me/Norfold_auth_bot",
}));
vi.mock("@capacitor/browser", () => ({ Browser: { open: mocks.open } }));
vi.mock("../../auth", () => ({
  useAuth: () => ({
    user: { id: auth.id, email: "reader@example.com", emailVerified: auth.emailVerified },
    authSessionId: auth.authSessionId,
  }),
}));

const token = "0123456789abcdef0123456789abcdef";
const unlinked = { linked: false, phone: null, username: null };
const linked = { linked: true, phone: "+880123456789", username: "reader" };
const linkedNoNumber = { linked: true, phone: null, username: "reader" };

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
function renderRow() {
  return render(<MemoryRouter><PhoneNumberRow /></MemoryRouter>);
}
async function start() {
  renderRow();
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "Verify via Telegram" }));
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-11T12:00:00Z"));
  vi.clearAllMocks();
  auth.id = "u1";
  auth.authSessionId = "session-1";
  auth.emailVerified = true;
  mocks.account.mockResolvedValue(unlinked);
  mocks.create.mockResolvedValue({
    token,
    deepLink: `https://t.me/Norfold_auth_bot?start=${token}`,
    expiresAt: "2026-11-11T12:10:00Z",
  });
  mocks.state.mockResolvedValue({ state: "pending", phone: null });
  mocks.open.mockResolvedValue(undefined);
  mocks.unlink.mockResolvedValue(undefined);
  // jsdom has no popup; every test starts on the in-app-browser path and the
  // reservation test overrides this.
  vi.spyOn(window, "open").mockReturnValue(null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Phone number row", () => {
  it("masks the number but keeps the country prefix and last four digits", () => {
    expect(maskPhone("+880123456789")).toBe("+880 •••• 6789");
    expect(maskPhone("+1 (555) 123-9876")).toBe("+155 •••• 9876");
  });

  it("never reveals a short number in full or overlaps the visible groups", () => {
    expect(maskPhone("1234567")).toBe("•••• 4567");
    expect(maskPhone("123456")).toBe("•••• 3456");
    expect(maskPhone("12345")).toBe("•••• 2345");
    expect(maskPhone("1234")).toBe("••••");
  });

  it("keeps the action hidden while loading and then offers the single verify action", async () => {
    renderRow();
    expect(screen.getByText("Checking…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Verify via Telegram" })).toBeNull();
    await flush();
    expect(screen.getByText("Not verified")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Verify via Telegram" })).toBeTruthy();
  });

  it("keeps the verify action on the row as a sibling, never nested inside it", async () => {
    renderRow();
    await flush();
    const row = screen.getByText("Phone number").closest(".fb-settings-row")!;
    const verify = screen.getByRole("button", { name: "Verify via Telegram" });
    expect(row.contains(verify)).toBe(false);
    expect(verify.previousElementSibling).toBe(row);
    expect(verify.closest(".fb-phone--inline-verify")).toBeTruthy();
  });

  it("requires a verified email before opening Telegram", async () => {
    auth.emailVerified = false;
    renderRow();
    await flush();
    expect(screen.getByText(/verify your email first/i)).toBeTruthy();
    const link = screen.getByRole("link", { name: "Phone number" });
    expect(link.getAttribute("href")).toBe("/verify");
    expect(screen.queryByRole("button", { name: "Verify via Telegram" })).toBeNull();
  });

  it("offers retry when the account lookup fails", async () => {
    mocks.account.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(unlinked);
    renderRow();
    await flush();
    expect(screen.getByText("Could not check")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await flush();
    expect(screen.getByRole("button", { name: "Verify via Telegram" })).toBeTruthy();
  });

  it("opens the link, counts down and settles on the verified number", async () => {
    mocks.state
      .mockResolvedValueOnce({ state: "pending", phone: null })
      .mockResolvedValueOnce({ state: "linked", phone: linked.phone });
    mocks.account.mockResolvedValueOnce(unlinked).mockResolvedValueOnce(linked);
    await start();
    expect(screen.getByText(/press Start/)).toBeTruthy();
    expect(screen.getByText(/10:00/)).toBeTruthy();
    await advance(3000);
    expect(screen.getByText(/9:57/)).toBeTruthy();
    await advance(3000);
    await flush();
    expect(screen.getByText(maskPhone(linked.phone))).toBeTruthy();
    expect(screen.getByText("Verified")).toBeTruthy();
    expect(screen.queryByText(/press Start/)).toBeNull();
  });

  it("reserves the Telegram window inside the click and points it at the deep link", async () => {
    const replace = vi.fn();
    const close = vi.fn();
    const open = vi.spyOn(window, "open").mockReturnValue({
      location: { replace },
      close,
    } as unknown as Window);
    await start();
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(replace).toHaveBeenCalledWith(`https://t.me/Norfold_auth_bot?start=${token}`);
    // The reserved tab replaced the popup the gesture would otherwise lose.
    expect(mocks.open).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByText(/press Start/)).toBeTruthy();
  });

  it("closes the reserved window when the token request fails", async () => {
    const close = vi.fn();
    vi.spyOn(window, "open").mockReturnValue({
      location: { replace: vi.fn() },
      close,
    } as unknown as Window);
    mocks.create.mockRejectedValueOnce(new Error("offline"));
    await start();
    expect(close).toHaveBeenCalled();
    expect(screen.getByText("Could not open Telegram. Please try again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Verify via Telegram" })).toBeTruthy();
  });

  it("retries the account read after the token links instead of expiring", async () => {
    mocks.state
      .mockResolvedValueOnce({ state: "pending", phone: null })
      .mockResolvedValueOnce({ state: "linked", phone: linked.phone });
    mocks.account
      .mockResolvedValueOnce(unlinked)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(linked);
    await start();
    await advance(3000);
    await advance(3000);
    await flush();
    expect(screen.queryByText(/expired/i)).toBeNull();
    expect(screen.getByText("Finishing…")).toBeTruthy();
    expect(screen.queryByText("Verified")).toBeNull();
    expect(screen.queryByRole("button", { name: "Verify via Telegram" })).toBeNull();
    await advance(3000);
    await flush();
    expect(screen.getByText(maskPhone(linked.phone))).toBeTruthy();
    expect(screen.getByText("Verified")).toBeTruthy();
    // The completed token can never be reverted by the old countdown.
    await advance(600000);
    expect(screen.queryByText(/expired/i)).toBeNull();
  });

  it("keeps finishing when the account snapshot is still unlinked after linking", async () => {
    mocks.state
      .mockResolvedValueOnce({ state: "pending", phone: null })
      .mockResolvedValueOnce({ state: "linked", phone: linked.phone });
    mocks.account
      .mockResolvedValueOnce(unlinked)
      .mockResolvedValueOnce(unlinked)
      .mockResolvedValueOnce(linked);
    await start();
    await advance(3000);
    await advance(3000);
    await flush();
    expect(screen.queryByText(/expired/i)).toBeNull();
    expect(screen.getByText("Finishing…")).toBeTruthy();
    expect(screen.getByText("Check again")).toBeTruthy();
    expect(screen.queryByText("Not verified")).toBeNull();
    await advance(3000);
    await flush();
    expect(screen.getByText("Verified")).toBeTruthy();
  });

  it("drops a waiting token when the signed-in account changes", async () => {
    const view = renderRow();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Verify via Telegram" }));
    await flush();
    expect(screen.getByText(/press Start/)).toBeTruthy();
    const tokenCalls = mocks.state.mock.calls.length;
    auth.id = "u2";
    view.rerender(<MemoryRouter><PhoneNumberRow /></MemoryRouter>);
    await flush();
    expect(screen.queryByText(/press Start/)).toBeNull();
    expect(screen.getByRole("button", { name: "Verify via Telegram" })).toBeTruthy();
    await advance(12000);
    expect(mocks.state).toHaveBeenCalledTimes(tokenCalls);
  });

  it("drops a waiting token when the same account signs in on a new auth session", async () => {
    const view = renderRow();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Verify via Telegram" }));
    await flush();
    expect(screen.getByText(/press Start/)).toBeTruthy();
    // Same account id; only the auth session changes. The token belonged to the
    // replaced session and must not survive into the new lifetime.
    auth.authSessionId = "session-2";
    view.rerender(<MemoryRouter><PhoneNumberRow /></MemoryRouter>);
    await flush();
    expect(screen.queryByText(/press Start/)).toBeNull();
    expect(screen.getByRole("button", { name: "Verify via Telegram" })).toBeTruthy();
    await advance(12000);
    expect(mocks.state).not.toHaveBeenCalled();
  });

  it("expires the waiting state and stops checking", async () => {
    await start();
    await advance(600000);
    expect(screen.getByText(/expired/i)).toBeTruthy();
    const count = mocks.state.mock.calls.length;
    await advance(60000);
    expect(mocks.state).toHaveBeenCalledTimes(count);
  });

  it("cancels waiting without leaving a poll running", async () => {
    await start();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Verify via Telegram" })).toBeTruthy();
    await advance(12000);
    expect(mocks.state).not.toHaveBeenCalled();
  });

  it("tells a linked account without a number to share it, and allows unlinking", async () => {
    mocks.account.mockResolvedValueOnce(linkedNoNumber).mockResolvedValueOnce(unlinked);
    renderRow();
    await flush();
    expect(screen.getByText("Number not shared")).toBeTruthy();
    expect(screen.getByText(/tap Share my number/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Telegram" }));
    expect(mocks.open).toHaveBeenCalledWith({ url: "https://t.me/Norfold_auth_bot" });
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    expect(screen.getByText(/does not sign you out/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm unlink" }));
    await flush();
    expect(mocks.unlink).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Verify via Telegram" })).toBeTruthy();
  });

  it("shows a verified number masked, with management behind the row", async () => {
    mocks.account.mockResolvedValueOnce(linked).mockResolvedValueOnce(unlinked);
    renderRow();
    await flush();
    expect(screen.getByText(maskPhone(linked.phone))).toBeTruthy();
    expect(screen.getByText("Verified")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    expect(screen.getByRole("button", { name: "Confirm unlink" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/does not sign you out/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm unlink" }));
    await flush();
    expect(screen.getByText("Not verified")).toBeTruthy();
  });

  it("backs off after a failed check", async () => {
    mocks.state.mockRejectedValueOnce(new Error("offline"));
    await start();
    await advance(3000);
    expect(screen.getByText(/could not check/i)).toBeTruthy();
    await advance(3000);
    expect(mocks.state).toHaveBeenCalledTimes(1);
    await advance(3000);
    expect(mocks.state).toHaveBeenCalledTimes(2);
  });

  it("stops timers on unmount", async () => {
    const view = renderRow();
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Verify via Telegram" }));
    await flush();
    view.unmount();
    await advance(12000);
    expect(mocks.state).not.toHaveBeenCalled();
  });
});
