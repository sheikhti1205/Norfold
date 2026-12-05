// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicUser } from "@norfold/shared";

const { mockSetUser, mockUpdateProfile, mockReadProviders } = vi.hoisted(() => ({
  mockSetUser: vi.fn(),
  mockUpdateProfile: vi.fn(),
  mockReadProviders: vi.fn(),
}));

const { mockUser } = vi.hoisted(() => ({
  mockUser: {
    value: null as PublicUser | null,
  },
}));

vi.mock("../auth", () => ({
  useAuth: () => ({ user: mockUser.value, setUser: mockSetUser }),
}));
vi.mock("../services/accountProviders", () => ({ readLinkedProviders: mockReadProviders }));
vi.mock("../services/profile", () => ({ updateMyProfile: mockUpdateProfile }));
vi.mock("../components/ProfileAvatarEditor", () => ({
  ProfileAvatarEditor: () => <div data-testid="avatar-editor" />,
}));
vi.mock("./AccountSettings", () => ({
  AccountSecuritySections: () => <section data-testid="account-security" aria-label="Account security">Log out and delete account</section>,
  SignInPasswordRow: () => (
    <div className="fb-settings-row" data-testid="sign-in-password">
      <span className="fb-settings-row-title">Sign-in password</span>
    </div>
  ),
  PhoneNumberRow: () => (
    <div className="fb-settings-row" data-testid="phone-number">
      <span className="fb-settings-row-title">Phone number</span>
      <span className="fb-settings-row-description">Verify through Telegram.</span>
    </div>
  ),
}));

import { Profile } from "./Profile";
import { ThemeProvider } from "../theme";

const trust = vi.hoisted(() => ({
  fetchReputationTier: vi.fn(),
  listMyRecoveries: vi.fn(),
}));
vi.mock("../services/trust", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/trust")>()),
  fetchReputationTier: trust.fetchReputationTier,
  listMyRecoveries: trust.listMyRecoveries,
}));

const baseUser: PublicUser = {
  id: "u1",
  username: "tester",
  email: "tester@example.com",
  phone: "+10000000000",
  emailVerified: true,
  phoneVerified: false,
  avatarUrl: null,
  displayName: "Tester Name",
  bio: null,
  locationLabel: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

afterEach(cleanup);

beforeEach(() => {
  vi.clearAllMocks();
  trust.fetchReputationTier.mockResolvedValue("TRUSTED");
  trust.listMyRecoveries.mockResolvedValue([
    { returnId: "r1", lostPostId: "p1", counterpartUserId: "u2", externalHelper: false, recoveredAt: "2026-10-01T00:00:00Z", myRating: 5, counterpartRating: 4 },
  ]);
  mockUser.value = { ...baseUser };
  mockReadProviders.mockResolvedValue(new Set(["email"]));
  // The self-only RPC returns the reloaded profile, so echo the submitted
  // fields the way the backend would; a test that saves a field can then assert
  // the published snapshot carries it.
  mockUpdateProfile.mockImplementation(async (patch: Partial<PublicUser>) => ({ ...baseUser, ...patch }));
});

function renderProfile() {
  return render(
    <MemoryRouter>
      <ThemeProvider>
        <Profile />
      </ThemeProvider>
    </MemoryRouter>,
  );
}

function renderProfileAtEdit() {
  return render(
    <MemoryRouter initialEntries={["/profile/edit"]}>
      <ThemeProvider>
        <Profile startEditing />
      </ThemeProvider>
    </MemoryRouter>,
  );
}

function openEditor() {
  fireEvent.click(screen.getByRole("button", { name: "Edit profile" }));
}

describe("Profile landing", () => {
  it("renders the identity hero with the portrait editor, name and copyable handle", () => {
    renderProfile();
    expect(screen.getByRole("heading", { level: 1, name: "Profile" })).toBeTruthy();
    expect(screen.getByText("Tester Name")).toBeTruthy();
    expect(screen.getByText("@tester")).toBeTruthy();
    expect(screen.getByTestId("avatar-editor")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit profile" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy username @tester" })).toBeTruthy();
    // Verification is one row in Sign-in & verification, never a hero chip.
    expect(screen.getByTestId("phone-number")).toBeTruthy();
    expect(screen.queryByText("Email verified")).toBeNull();
    expect(screen.queryByRole("button", { name: "Verify mobile" })).toBeNull();
  });

  it("opens the inline editor with display name, bio and location", () => {
    renderProfile();
    expect(screen.queryByRole("textbox")).toBeNull();
    openEditor();
    expect(screen.getByRole("textbox", { name: /display name/i })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: /bio/i })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: /location/i })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: /username/i })).toBeNull();
    expect(screen.queryByRole("textbox", { name: /email/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Save profile" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("saves display name, bio and location through the self-only RPC", async () => {
    renderProfile();
    openEditor();
    fireEvent.change(screen.getByRole("textbox", { name: /display name/i }), {
      target: { value: "  New Name  " },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /bio/i }), { target: { value: "hi" } });
    fireEvent.change(screen.getByRole("textbox", { name: /location/i }), {
      target: { value: "Dhaka" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
    await waitFor(() =>
      expect(mockUpdateProfile).toHaveBeenCalledWith({
        displayName: "New Name",
        bio: "hi",
        locationLabel: "Dhaka",
      }),
    );
    await waitFor(() =>
      expect(mockSetUser).toHaveBeenCalledWith(
        expect.objectContaining({ displayName: "New Name", locationLabel: "Dhaka" }),
      ),
    );
    expect(await screen.findByText("Profile saved.")).toBeTruthy();
  });

  it("shows a live bio character count against the 280 limit", () => {
    renderProfile();
    openEditor();
    expect(screen.getByText("0/280")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: /bio/i }), { target: { value: "hello" } });
    expect(screen.getByText("5/280")).toBeTruthy();
  });

  it("keeps the identity save disabled until something changes", () => {
    renderProfile();
    openEditor();
    const save = screen.getByRole("button", { name: "Save profile" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: /display name/i }), {
      target: { value: "Changed" },
    });
    expect(save.disabled).toBe(false);
  });

  it("cancels the draft and closes the editor", () => {
    renderProfile();
    openEditor();
    fireEvent.change(screen.getByRole("textbox", { name: /display name/i }), {
      target: { value: "Changed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("Tester Name")).toBeTruthy();
    expect(mockUpdateProfile).not.toHaveBeenCalled();
  });

  it("returns focus to the pencil after Cancel", () => {
    renderProfile();
    openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit profile" }));
  });

  it("returns the legacy editor to /profile when cancelled", () => {
    render(
      <MemoryRouter initialEntries={["/profile/edit"]}>
        <ThemeProvider>
          <Routes>
            <Route path="/profile/edit" element={<Profile startEditing />} />
            <Route path="/profile" element={<p>Profile landed</p>} />
          </Routes>
        </ThemeProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Profile landed")).toBeTruthy();
  });

  it("refuses a blank display name without calling the backend", async () => {
    renderProfile();
    openEditor();
    fireEvent.change(screen.getByRole("textbox", { name: /display name/i }), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
    expect(await screen.findByText(/enter a display name/i)).toBeTruthy();
    expect(mockUpdateProfile).not.toHaveBeenCalled();
  });

  it("surfaces identity save failures as human copy, never raw errors", async () => {
    mockUpdateProfile.mockRejectedValueOnce(new Error("Network request failed"));
    renderProfile();
    openEditor();
    fireEvent.change(screen.getByRole("textbox", { name: /display name/i }), {
      target: { value: "Changed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/could not save/i);
    expect(alert.textContent).not.toContain("Network request failed");
  });

  it("closes the editor when the signed-in account changes", () => {
    const view = renderProfile();
    openEditor();
    expect(screen.getByRole("textbox", { name: /display name/i })).toBeTruthy();
    mockUser.value = { ...baseUser, id: "u2", displayName: "Second account" };
    view.rerender(
      <MemoryRouter>
        <ThemeProvider>
          <Profile />
        </ThemeProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("Second account")).toBeTruthy();
  });

  it("ignores an earlier save when the account changes", async () => {
    let resolveSave!: (value: PublicUser) => void;
    mockUpdateProfile.mockReturnValueOnce(
      new Promise<PublicUser>((resolve) => { resolveSave = resolve; }),
    );
    const view = renderProfile();
    openEditor();
    fireEvent.change(screen.getByRole("textbox", { name: /display name/i }), {
      target: { value: "Old draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
    // The write must be in flight before the account switch, otherwise the
    // editor fences it before it ever reaches the backend and the test proves
    // nothing about a late answer.
    await waitFor(() => expect(mockUpdateProfile).toHaveBeenCalledTimes(1));

    mockUser.value = { ...baseUser, id: "u2", displayName: "Second account" };
    view.rerender(
      <MemoryRouter>
        <ThemeProvider>
          <Profile />
        </ThemeProvider>
      </MemoryRouter>,
    );
    await act(async () => {
      resolveSave({ ...baseUser, displayName: "Old draft" });
    });
    expect(mockSetUser).not.toHaveBeenCalled();
  });

  it("opens the same inline editor from the legacy /profile/edit route", () => {
    renderProfileAtEdit();
    expect(screen.getByRole("heading", { level: 1, name: "Edit profile" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to Profile" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: /display name/i })).toBeTruthy();
    expect(screen.getByText("@tester")).toBeTruthy();
    expect(screen.getByText("tester@example.com")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: /username/i })).toBeNull();
    expect(screen.queryByRole("textbox", { name: /email/i })).toBeNull();
  });

  it("opens the editor in the identity pane, not the account pane", () => {
    renderProfile();
    openEditor();
    const panes = document.querySelectorAll(".fb-profile-wide-pane");
    expect(panes).toHaveLength(2);
    expect(panes[0]!.contains(screen.getByRole("region", { name: "Edit profile" }))).toBe(true);
    expect(panes[1]!.contains(screen.getByRole("region", { name: "Edit profile" }))).toBe(false);
  });

  it("copies the handle on press, with the clipboard as the single write", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderProfile();
    fireEvent.click(screen.getByRole("button", { name: "Copy username @tester" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("@tester"));
    expect(await screen.findByText("Copied")).toBeTruthy();
  });

  it("shows Google as linked only when the session says it is", async () => {
    mockReadProviders.mockResolvedValue(new Set(["email", "google"]));
    renderProfile();
    const region = await screen.findByRole("region", { name: "Sign-in & verification" });
    expect(await within(region).findByText("Connected")).toBeTruthy();
    expect(within(region).queryByText("Not linked")).toBeNull();
  });

  it("does not claim Google is linked on an email-only account", async () => {
    renderProfile();
    const region = await screen.findByRole("region", { name: "Sign-in & verification" });
    expect(await within(region).findByText("Not linked")).toBeTruthy();
    expect(within(region).queryByText("Connected")).toBeNull();
  });

  it("keeps one Phone number row in Sign-in & verification, not the hero", async () => {
    renderProfile();
    const group = await screen.findByRole("region", { name: "Sign-in & verification" });
    expect(within(group).getByTestId("phone-number")).toBeTruthy();
    expect(screen.getAllByText("Phone number")).toHaveLength(1);
    // The old hero chip, duplicate status row and separate Telegram block are gone.
    const hero = screen.getByRole("region", { name: "Your identity" });
    expect(within(hero).queryByText(/phone|mobile/i)).toBeNull();
    expect(screen.queryByRole("region", { name: "Telegram" })).toBeNull();
    expect(screen.queryByText("Mobile number")).toBeNull();
  });

  it("keeps verification out of the identity hero", () => {
    renderProfile();
    const hero = screen.getByRole("region", { name: "Your identity" });
    expect(within(hero).queryByText(/verified/i)).toBeNull();
    expect(within(hero).queryByRole("button", { name: /verify/i })).toBeNull();
  });

  it("keeps chat-owned controls out of Profile", () => {
    renderProfile();
    // Contact rules, auto-connect and backup belong to Chat. Profile is
    // identity and sign-in security, so it must not repeat them.
    expect(screen.queryByRole("region", { name: "Drive access" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Chat backup" })).toBeNull();
    expect(screen.queryByText(/contact rules/i)).toBeNull();
    expect(screen.queryByText(/who can message you/i)).toBeNull();
  });

  it("keeps the email address on one line", () => {
    renderProfile();
    const region = screen.getByRole("region", { name: "Sign-in & verification" });
    const label = within(region).getByText("Email");
    const row = label.closest(".fb-settings-row");
    expect(row).toBeTruthy();
    // One-line rows replaced the old wrapped address block.
    expect(row!.classList.contains("fb-profile-email-row")).toBe(false);
    expect(within(region).getByText("tester@example.com").getAttribute("title")).toBe("tester@example.com");
    // Every one-line connected row carries the hook the phone-width override
    // targets, so a future row cannot silently fall back to the wrapped layout.
    // The Phone number row is multi-line (status, steps, actions), so it keeps
    // the standard shrinkable settings-row copy instead.
    for (const title of ["Google", "Email"]) {
      const accountRow = within(region).getByText(title).closest(".fb-settings-row");
      expect(accountRow?.classList.contains("fb-profile-account-row"), title).toBe(true);
    }
    // Telegram is not a second row here.
    expect(within(region).queryByText("Telegram")).toBeNull();
  });

  it("shows security controls without redundant account and device links", () => {
    renderProfile();
    expect(screen.getByRole("region", { name: "Sign-in & verification" })).toBeTruthy();
    expect(screen.getByTestId("account-security")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Sign-in & security" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Devices" })).toBeNull();
  });

  it("links to the public profile route for the signed-in user", () => {
    renderProfile();
    const link = screen.getByRole("link", { name: /public profile/i });
    expect(link.getAttribute("href")).toBe("/u/tester");
  });

  it("offers a real Verify action when the email is unverified", () => {
    mockUser.value = { ...baseUser, emailVerified: false };
    renderProfile();
    const row = screen.getByText("Email").closest(".fb-settings-row")!;
    expect(row.textContent).toContain("Not verified");
    const link = screen.getByRole("link", { name: "Email" });
    expect(link.getAttribute("href")).toBe("/verify");
  });

  it("keeps the public profile action without repeating primary navigation", () => {
    renderProfile();
    const nav = screen.getByRole("navigation", { name: "Profile actions" });
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/u/tester",
    ]);
    for (const link of links) expect(link.tagName).toBe("A");
    expect(within(nav).getByText("Public profile")).toBeTruthy();
  });

  it("keeps the mobile number and email out of the public identity hero", async () => {
    renderProfile();
    const identity = await screen.findByRole("region", { name: "Your identity" });
    expect(identity.textContent).not.toMatch(/tester@example\.com|\+10000000000/);
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("button", { name: /log out|sign out/i })).toBeNull();
  });

  it("shows the server-owned reputation label on the own profile", async () => {
    renderProfile();
    const region = await screen.findByRole("region", { name: "Reputation" });
    expect(await within(region).findByText("Trusted")).toBeTruthy();
    expect(trust.fetchReputationTier).toHaveBeenCalledWith("u1");
  });

  it("keeps trust honest while loading and when the server refuses", async () => {
    let reject!: (error: Error) => void;
    trust.fetchReputationTier.mockReturnValue(new Promise((_ok, no) => { reject = no; }));
    renderProfile();
    const region = await screen.findByRole("region", { name: "Reputation" });
    expect(within(region).getByRole("status").textContent).toMatch(/checking your reputation/i);
    reject(new Error("offline"));
    expect(await within(region).findByText(/reputation is unavailable right now/i)).toBeTruthy();
    expect(within(region).queryByText(/trusted|established|^new$/i)).toBeNull();
  });

  it("keeps identity in the narrow pane and the account controls in the flexible one", async () => {
    renderProfile();
    const panes = document.querySelectorAll(".fb-profile-wide-pane");
    expect(panes).toHaveLength(2);
    expect(panes[0]!.contains(await screen.findByRole("region", { name: "Your identity" }))).toBe(true);
    expect(panes[0]!.contains(screen.getByRole("region", { name: "Reputation" }))).toBe(true);
    expect(panes[1]!.contains(screen.getByRole("region", { name: "Sign-in & verification" }))).toBe(true);
    expect(panes[1]!.contains(screen.getByTestId("account-security"))).toBe(true);
    expect(panes[1]!.contains(screen.getByRole("navigation", { name: "Profile actions" }))).toBe(true);
  });

  it("renders nothing when there is no signed-in user", () => {
    mockUser.value = null;
    const { container } = renderProfile();
    expect(container.textContent).toBe("");
  });
});
