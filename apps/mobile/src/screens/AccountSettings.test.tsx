// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicUser } from "@norfold/shared";

const { mockLogout, mockFinishDeletion, mockUser, mockRequestDeletion, mockTelegramAccount, mockSetPassword, mockHasPassword, mockRefreshPasswordPresence } = vi.hoisted(() => ({
  mockLogout: vi.fn(),
  mockFinishDeletion: vi.fn(),
  mockRequestDeletion: vi.fn(),
  mockTelegramAccount: vi.fn(),
  mockSetPassword: vi.fn(async (_password: string) => undefined),
  mockUser: {
    value: null as PublicUser | null,
  },
  mockHasPassword: { value: null as boolean | null },
  mockRefreshPasswordPresence: vi.fn(async () => true),
}));

vi.mock("../auth", () => ({
  useAuth: () => ({
    user: mockUser.value,
    logout: mockLogout,
    finishAccountDeletion: (accountId: string) => mockFinishDeletion(accountId),
    retryDeletionCleanup: () => mockLogout(),
    refreshUser: vi.fn(),
    hasPassword: mockHasPassword.value,
    refreshPasswordPresence: mockRefreshPasswordPresence,
  }),
}));

vi.mock("../services/auth", () => ({
  requestAccountDeletion: (...args: unknown[]) => mockRequestDeletion(...args),
  setAccountPassword: (password: string) => mockSetPassword(password),
  // ProfileAvatarEditor's service imports this module; the avatar path is not
  // exercised here, but the named import must resolve.
  fetchMe: vi.fn(),
}));

vi.mock("../services/profile", () => ({
  updateMyProfile: vi.fn(),
}));

vi.mock("../services/telegram", () => ({
  getTelegramAccount: (...args: unknown[]) => mockTelegramAccount(...args),
  createTelegramLink: vi.fn(),
  getTelegramLinkState: vi.fn(),
  unlinkTelegram: vi.fn(),
  TELEGRAM_BOT_URL: "https://t.me/Norfold_auth_bot",
}));

vi.mock("@capacitor/browser", () => ({ Browser: { open: vi.fn() } }));

import { AccountSettings } from "./AccountSettings";
import { aiCredentials } from "../services/aiCredentials";
import { ApiError } from "../services/session";

const verifiedUser: PublicUser = {
  id: "u1",
  username: "tester",
  email: "tester@example.com",
  phone: "+8801812345678",
  emailVerified: true,
  phoneVerified: false,
  avatarUrl: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

function renderAccount() {
  const utils = render(
    <MemoryRouter>
      <AccountSettings />
    </MemoryRouter>,
  );
  return utils;
}

/** Sign-in, contact rules and deletion now live inside the merged Profile
 *  surface; scope account assertions there so Profile's own status notes do
 *  not satisfy or break them. */
function accountSecurity() {
  return within(screen.getByTestId("account-security"));
}

const F08_SESSION_KEY = "F08-SESSION-ONLY-u1-KEY";
const F08_SAVED_KEY = "F08-REMEMBERED-u1-KEY";
const F08_PHRASE = "f08 unlock phrase";

afterEach(async () => {
  cleanup();
  await aiCredentials.removeAccountCredentials("u1");
  aiCredentials.clearSession();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockUser.value = { ...verifiedUser };
  mockHasPassword.value = true;
  mockRefreshPasswordPresence.mockResolvedValue(true);
  mockLogout.mockResolvedValue(undefined);
  mockFinishDeletion.mockResolvedValue(undefined);
  mockTelegramAccount.mockReset().mockResolvedValue({ linked: false, phone: null, username: null });
});

describe("AccountSettings", () => {
  it("adds a sign-in password for a Google account without any email code", async () => {
    mockHasPassword.value = false;
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /sign-in password/i }));
    // The reset-email step is gone: no code field and no "Send code" action,
    // so this path can never request a password-reset email.
    expect(screen.queryByLabelText("Email code")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send code" })).toBeNull();
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "password123" } });
    fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "password123" } });
    fireEvent.click(screen.getByRole("button", { name: "Add password" }));
    await waitFor(() => expect(mockSetPassword).toHaveBeenCalledWith("password123"));
    await waitFor(() => expect(screen.queryByLabelText("New password")).toBeNull());
    expect(mockRefreshPasswordPresence).toHaveBeenCalled();
    expect(screen.getByText(/you can sign in with your email and this password/i)).toBeTruthy();
  });

  it("changes an existing password on the signed-in session, with no email code", async () => {
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /sign-in password/i }));
    expect(screen.queryByLabelText("Email code")).toBeNull();
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "password456" } });
    fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "password456" } });
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    await waitFor(() => expect(mockSetPassword).toHaveBeenCalledWith("password456"));
    expect(mockRefreshPasswordPresence).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByLabelText("New password")).toBeNull());
  });

  it("never tells an account that already has a password to choose one", () => {
    renderAccount();
    expect(screen.getByText(/you can sign in with your email and this password/i)).toBeTruthy();
    expect(screen.queryByText(/choose a password/i)).toBeNull();
  });

  it("asks a Google account with no password to add one", () => {
    mockHasPassword.value = false;
    renderAccount();
    expect(screen.getByText(/add a password/i)).toBeTruthy();
    expect(screen.queryByText(/you can sign in with your email and this password/i)).toBeNull();
  });

  it("waits for the server before claiming a password is missing", () => {
    mockHasPassword.value = null;
    renderAccount();
    expect(screen.getByText(/checking your sign-in methods/i)).toBeTruthy();
    expect(screen.queryByText(/add a password/i)).toBeNull();
  });

  it("refuses a mismatched or short sign-in password without writing it", async () => {
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /sign-in password/i }));
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "short" } });
    fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "short" } });
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/at least 8/i);
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "password123" } });
    fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "password124" } });
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/do not match/i);
    expect(mockSetPassword).not.toHaveBeenCalled();
  });

  it("keeps the form open and shows the real error when the password write fails", async () => {
    mockHasPassword.value = false;
    mockSetPassword.mockRejectedValue(new ApiError("Authentication failed. Please try again.", 400));
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /sign-in password/i }));
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "password123" } });
    fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "password123" } });
    fireEvent.click(screen.getByRole("button", { name: "Add password" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Authentication failed. Please try again.");
    expect(screen.getByLabelText("New password")).toBeTruthy();
    expect(screen.queryByText(/you can sign in with your email and this password/i)).toBeNull();
    expect(mockSetPassword).toHaveBeenCalledTimes(1);
  });

  it("does not claim confirmation when the server cannot verify the saved password", async () => {
    mockHasPassword.value = false;
    mockSetPassword.mockResolvedValueOnce(undefined);
    mockRefreshPasswordPresence.mockRejectedValueOnce(new Error("offline"));
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /sign-in password/i }));
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "password123" } });
    fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "password123" } });
    fireEvent.click(screen.getByRole("button", { name: "Add password" }));
    expect(await screen.findByText(/saved.*couldn't verify/i)).toBeTruthy();
    expect(screen.queryByText(/you can sign in with your email and this password/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText(/you can sign in with your email and this password/i)).toBeTruthy());
    expect(mockSetPassword).toHaveBeenCalledTimes(1);
  });

  it("renders one profile heading with a back target of /settings", () => {
    renderAccount();
    expect(screen.getByRole("heading", { level: 1, name: "Profile" })).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    const back = screen.getByRole("button", { name: "Back to Settings" });
    expect(back).toBeTruthy();
  });

  it("renders username and email as information, never as inputs", () => {
    const { container } = renderAccount();
    expect(screen.getByRole("button", { name: "Copy username @tester" })).toBeTruthy();
    expect(screen.getByText("tester@example.com")).toBeTruthy();
    // No editable fields on this screen until the inline editor opens. The only
    // input is the portrait's hidden file picker, which the camera owns.
    expect(container.querySelectorAll('input:not([type="file"])').length).toBe(0);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Add profile photo" })).toBeTruthy();
  });

  it("shows a verified status for a verified email and no verify action", () => {
    renderAccount();
    const row = screen.getByText("Email").closest(".fb-settings-row")!;
    expect(row.textContent).toContain("Verified");
    expect(row.querySelector("a")).toBeNull();
    expect(screen.queryByRole("link", { name: "Email" })).toBeNull();
  });

  it("offers the real verify-email action only while the email is unverified", () => {
    mockUser.value = { ...verifiedUser, emailVerified: false };
    renderAccount();
    const row = screen.getByText("Email").closest(".fb-settings-row")!;
    expect(row.textContent).toContain("Not verified");
    const link = screen.getByRole("link", { name: "Email" });
    expect(link.getAttribute("href")).toBe("/verify");
  });

  it("never shows phone verification or unavailable-in-this-build copy", () => {
    mockUser.value = { ...verifiedUser, emailVerified: false };
    renderAccount();
    expect(screen.queryByText(/phone verification/i)).toBeNull();
    expect(screen.queryByText(/unavailable in this build/i)).toBeNull();
    expect(screen.queryByText(/isn't available/i)).toBeNull();
  });

  it("keeps one Phone number row and never shows the retired typed number", async () => {
    renderAccount();
    const row = (await screen.findByText("Phone number")).closest(".fb-settings-row")!;
    await waitFor(() => expect(row.textContent).toContain("Not verified"));
    // The typed signup number is retired: only Telegram can prove a number.
    expect(row.textContent).not.toContain("+8801812345678");
    expect(screen.getAllByText("Phone number")).toHaveLength(1);
    expect(screen.queryByText("Mobile number")).toBeNull();
  });

  it("offers the Phone number row once, with its status and action together", async () => {
    renderAccount();
    const group = await screen.findByRole("region", { name: "Sign-in & verification" });
    const row = within(group).getByText("Phone number").closest(".fb-settings-row")!;
    await waitFor(() => expect(row.textContent).toContain("Not verified"));
    expect(within(group).getByRole("button", { name: "Verify via Telegram" })).toBeTruthy();
    // No separate Telegram block or duplicate summary row competes with it.
    expect(screen.queryByRole("region", { name: "Telegram" })).toBeNull();
    expect(screen.getAllByText("Phone number")).toHaveLength(1);
  });

  it("falls back to canonical initials when there is no profile photo", () => {
    renderAccount();
    expect(screen.queryByRole("img")).toBeNull();
    // Decorative canonical avatar; the username row carries the meaning.
    expect(screen.getByTestId("user-avatar").textContent).toBe("TE");
  });

  it("shows the profile photo when one exists", () => {
    mockUser.value = { ...verifiedUser, avatarUrl: "https://example.com/a.png" };
    const { container } = renderAccount();
    // Decorative photo inside the canonical avatar (the username row carries the meaning).
    const img = container.querySelector('[data-testid="user-avatar"] img') as HTMLImageElement;
    expect(img?.src).toBe("https://example.com/a.png");
  });

  it("signs out with the same semantics as the profile screen", async () => {
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /log out/i }));
    await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
  });

  it("keeps Log out apart from the sign-in and verification group", async () => {
    renderAccount();
    const button = await screen.findByRole("button", { name: "Log out" });
    const group = screen.getByRole("region", { name: "Sign-in & verification" });
    expect(group.contains(button)).toBe(false);
    expect(within(group).queryByText(/log out/i)).toBeNull();
  });

  it("logs out immediately with no removal notice when no credentials are stored", async () => {
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /log out/i }));
    await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
    expect(accountSecurity().queryByRole("status")).toBeNull();
    expect(screen.queryByRole("button", { name: /remove keys and log out/i })).toBeNull();
  });

  it("shows the key-removal notice and requires confirm when a session key is stored", async () => {
    await aiCredentials.connect("u1", F08_SESSION_KEY, { remember: false, provider: "openai" });
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /log out/i }));
    const notice = await accountSecurity().findByRole("status");
    expect(notice.textContent).toMatch(/remove.*stored AI provider keys/i);
    expect(mockLogout).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(F08_SESSION_KEY);
    fireEvent.click(screen.getByRole("button", { name: /remove keys and log out/i }));
    await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
    expect(document.body.textContent).not.toContain(F08_SESSION_KEY);
  });

  it("shows the key-removal notice for a remembered (persisted) key after a session wipe", async () => {
    await aiCredentials.connect("u1", F08_SAVED_KEY, {
      remember: true,
      passphrase: F08_PHRASE,
      provider: "openai",
    });
    aiCredentials.clearSession();
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /log out/i }));
    const notice = await accountSecurity().findByRole("status");
    expect(notice.textContent).toMatch(/remove.*stored AI provider keys/i);
    expect(mockLogout).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(F08_SAVED_KEY);
    fireEvent.click(screen.getByRole("button", { name: /remove keys and log out/i }));
    await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
  });

  it("cancelling the removal notice aborts the sign-out", async () => {
    await aiCredentials.connect("u1", F08_SESSION_KEY, { remember: false, provider: "openai" });
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /log out/i }));
    await accountSecurity().findByRole("status");
    expect(mockLogout).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(accountSecurity().queryByRole("status")).toBeNull();
    expect(mockLogout).not.toHaveBeenCalled();
  });

  it("renders nothing when there is no signed-in user", () => {
    mockUser.value = null;
    const { container } = renderAccount();
    expect(container.textContent).toBe("");
  });

  it("shows the delete section unarmed with no confirm input", () => {
    renderAccount();
    expect(screen.getByRole("button", { name: /delete account/i })).toBeTruthy();
    expect(screen.queryByLabelText(/type your email address/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /permanently delete/i })).toBeNull();
  });

  it("requires the exact account email before the permanent delete button enables", () => {
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /delete account/i }));
    const input = screen.getByLabelText(/type your email address/i) as HTMLInputElement;
    const confirm = screen.getByRole("button", { name: /permanently delete/i }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "someone-else@example.com" } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "TESTER@example.com" } });
    expect(confirm.disabled).toBe(false);
  });

  it("deletes on the server, shows the success panel, then runs the logout wipe", async () => {
    mockRequestDeletion.mockResolvedValue({ storageRemoved: 2 });
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /delete account/i }));
    fireEvent.change(screen.getByLabelText(/type your email address/i), {
      target: { value: "tester@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /permanently delete/i }));
    await waitFor(() => expect(mockRequestDeletion).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockFinishDeletion).toHaveBeenCalledWith("u1"));
    expect(accountSecurity().getByRole("status").textContent).toMatch(/permanently deleted/i);
  });

  it("does not claim local cleanup succeeded when logout fails", async () => {
    mockRequestDeletion.mockResolvedValue({ storageRemoved: 2 });
    mockFinishDeletion.mockRejectedValue(new Error("Local cleanup failed"));
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /delete account/i }));
    fireEvent.change(screen.getByLabelText(/type your email address/i), { target: { value: "tester@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /permanently delete/i }));
    await screen.findByRole("alert");
    expect(document.body.textContent).not.toContain("stored keys removed");
    expect(mockRequestDeletion).toHaveBeenCalledWith("u1");
    expect(screen.queryByRole("button", { name: /permanently delete/i })).toBeNull();
  });

  it("does not log a newly switched account out after an old deletion settles", async () => {
    let finish!: (result: { storageRemoved: number }) => void;
    mockRequestDeletion.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const view = renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /delete account/i }));
    fireEvent.change(screen.getByLabelText(/type your email address/i), { target: { value: "tester@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /permanently delete/i }));
    mockUser.value = { ...verifiedUser, id: "u2", email: "other@example.com" };
    view.rerender(<MemoryRouter><AccountSettings /></MemoryRouter>);
    finish({ storageRemoved: 2 });
    await waitFor(() => expect(screen.getByText("other@example.com")).toBeTruthy());
    await waitFor(() => expect(mockFinishDeletion).toHaveBeenCalledWith("u1"));
    expect(mockLogout).not.toHaveBeenCalled();
    expect(screen.queryByText(/permanently deleted/i)).toBeNull();
    expect(screen.queryByLabelText(/type your email address/i)).toBeNull();
  });

  it("keeps the account and shows an alert when the server purge fails", async () => {
    mockRequestDeletion.mockRejectedValue(new Error("Account deletion failed: storage list failed: boom"));
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /delete account/i }));
    fireEvent.change(screen.getByLabelText(/type your email address/i), {
      target: { value: "tester@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /permanently delete/i }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Something went wrong. Try again."));
    expect(mockRequestDeletion).toHaveBeenCalledWith("u1");
    expect(mockFinishDeletion).not.toHaveBeenCalled();
    expect(mockLogout).not.toHaveBeenCalled();
    expect(accountSecurity().queryByRole("status")).toBeNull();
  });

  it("cancelling the delete confirm disarms without calling the server", () => {
    renderAccount();
    fireEvent.click(screen.getByRole("button", { name: /delete account/i }));
    expect(screen.getByLabelText(/type your email address/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(screen.queryByLabelText(/type your email address/i)).toBeNull();
    expect(mockRequestDeletion).not.toHaveBeenCalled();
    expect(mockLogout).not.toHaveBeenCalled();
  });

  // Telegram owns phone verification; the old SMS replacement gate is gone.
  it("offers Telegram as the only verification lane, without SMS copy", async () => {
    renderAccount();
    const row = (await screen.findByText("Phone number")).closest(".fb-settings-row")!;
    await waitFor(() => expect(row.textContent).toContain("Not verified"));
    expect(row.textContent).not.toMatch(/text messages/i);
    expect(screen.getByRole("button", { name: "Verify via Telegram" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /text message/i })).toBeNull();
  });

  it("shows the server-verified Telegram number masked, marked verified once", async () => {
    mockTelegramAccount.mockResolvedValue({ linked: true, phone: "+8801912345678", username: "reader" });
    renderAccount();
    const row = (await screen.findByText("Phone number")).closest(".fb-settings-row")!;
    await waitFor(() => expect(row.textContent).toContain("+880 •••• 5678"));
    expect(row.textContent).toContain("Verified");
    // The full number never renders on the account surface.
    expect(screen.queryByText("+8801912345678")).toBeNull();
    expect(screen.queryByText("Mobile verified")).toBeNull();
  });

  it("distinguishes a linked account from a verified number", async () => {
    mockTelegramAccount.mockResolvedValue({ linked: true, phone: null, username: "reader" });
    renderAccount();
    const row = (await screen.findByText("Phone number")).closest(".fb-settings-row")!;
    await waitFor(() => expect(row.textContent).toContain("Number not shared"));
    expect(row.textContent).not.toContain("Verified");
    expect(row.textContent).not.toContain("+8801912345678");
  });

  it("stays honest when the Telegram state cannot be checked", async () => {
    mockTelegramAccount.mockRejectedValue(new Error("offline"));
    renderAccount();
    const row = (await screen.findByText("Phone number")).closest(".fb-settings-row")!;
    await waitFor(() => expect(row.textContent).toContain("Could not check"));
    expect(row.textContent).not.toContain("Verified");
  });
});
