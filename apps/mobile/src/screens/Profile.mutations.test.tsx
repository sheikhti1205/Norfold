// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicUser } from "@norfold/shared";

const state = vi.hoisted(() => ({
  user: null as PublicUser | null,
  setUser: vi.fn(),
  updateProfile: vi.fn(),
  upload: vi.fn(),
  remove: vi.fn(),
  normalize: vi.fn(),
  choose: vi.fn(),
}));

vi.mock("../auth", () => ({
  useAuth: () => ({ user: state.user, setUser: state.setUser }),
}));
vi.mock("../services/profile", () => ({
  updateMyProfile: (...args: unknown[]) => state.updateProfile(...args),
}));
vi.mock("../services/avatar", () => ({
  uploadAvatar: (...args: unknown[]) => state.upload(...args),
  removeAvatar: (...args: unknown[]) => state.remove(...args),
}));
vi.mock("../services/image", () => ({
  normalizeImage: (...args: unknown[]) => state.normalize(...args),
}));
vi.mock("../services/media/nativeMedia", () => ({
  chooseNativeImage: (...args: unknown[]) => state.choose(...args),
  isNativeMediaIntakeAvailable: () => false,
}));
vi.mock("../services/accountProviders", () => ({
  readLinkedProviders: async () => new Set(["email"]),
}));
vi.mock("../services/trust", () => ({
  fetchReputationTier: async () => "TRUSTED",
  listMyRecoveries: async () => [],
  REPUTATION_TIER_LABELS: { NEW: "New", NORMAL: "Normal", TRUSTED: "Trusted" },
}));
vi.mock("./AccountSettings", () => ({
  AccountSecuritySections: () => null,
  PhoneNumberRow: () => null,
  SignInPasswordRow: () => null,
}));

import { Profile } from "./Profile";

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(cleanup);

beforeEach(() => {
  vi.clearAllMocks();
  state.user = { ...baseUser };
});

describe("Profile identity and portrait writes", () => {
  it("serialises the two writes so the later snapshot keeps both fields", async () => {
    const identity = deferred<PublicUser>();
    const photo = deferred<PublicUser>();
    state.updateProfile.mockReturnValueOnce(identity.promise);
    state.upload.mockReturnValueOnce(photo.promise);
    state.normalize.mockResolvedValue({
      blob: new Blob(["web-bytes"], { type: "image/jpeg" }),
      mimeType: "image/jpeg",
      width: 8,
      height: 8,
    });

    render(
      <MemoryRouter>
        <Profile />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit profile" }));
    fireEvent.change(screen.getByRole("textbox", { name: /display name/i }), {
      target: { value: "New Name" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
    await waitFor(() => expect(state.updateProfile).toHaveBeenCalledTimes(1));

    const file = new File(["raw"], "me.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("Choose profile photo"), { target: { files: [file] } });
    await waitFor(() => expect(state.normalize).toHaveBeenCalledTimes(1));
    // Let the normalization continuation run: without the queue this is where
    // the upload would start, before the identity write committed.
    await act(async () => {});

    // The photo write must not start while the identity write is in flight;
    // otherwise its fetchMe snapshot would carry the old display name and the
    // last setUser would roll it back.
    expect(state.upload).not.toHaveBeenCalled();

    await act(async () => {
      identity.resolve({ ...baseUser, displayName: "New Name" });
    });
    await waitFor(() => expect(state.upload).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(state.setUser).toHaveBeenCalledWith(
        expect.objectContaining({ displayName: "New Name" }),
      ),
    );

    await act(async () => {
      photo.resolve({
        ...baseUser,
        displayName: "New Name",
        avatarUrl: "https://cdn.test/new.jpg",
      });
    });
    await waitFor(() =>
      expect(state.setUser).toHaveBeenLastCalledWith(
        expect.objectContaining({
          displayName: "New Name",
          avatarUrl: "https://cdn.test/new.jpg",
        }),
      ),
    );
  });

  it("lets the photo write proceed after a failed identity write", async () => {
    const identity = deferred<PublicUser>();
    state.updateProfile.mockReturnValueOnce(identity.promise);
    state.upload.mockResolvedValueOnce({ ...baseUser, avatarUrl: "https://cdn.test/new.jpg" });
    state.normalize.mockResolvedValue({
      blob: new Blob(["web-bytes"], { type: "image/jpeg" }),
      mimeType: "image/jpeg",
      width: 8,
      height: 8,
    });

    render(
      <MemoryRouter>
        <Profile />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit profile" }));
    fireEvent.change(screen.getByRole("textbox", { name: /display name/i }), {
      target: { value: "New Name" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
    await waitFor(() => expect(state.updateProfile).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText("Choose profile photo"), {
      target: { files: [new File(["raw"], "me.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(state.normalize).toHaveBeenCalledTimes(1));
    // Flush the normalization continuation so the assertion below is a real
    // queue check rather than a race against the mock's settlement.
    await act(async () => {});
    expect(state.upload).not.toHaveBeenCalled();

    await act(async () => {
      identity.reject(new Error("offline"));
    });

    // A failed identity save must not leave the queue stuck.
    await waitFor(() => expect(state.upload).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(state.setUser).toHaveBeenCalledWith(
        expect.objectContaining({ avatarUrl: "https://cdn.test/new.jpg" }),
      ),
    );
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not save/i);
  });

  it("holds the identity save behind an in-flight photo and keeps both fields", async () => {
    const photo = deferred<PublicUser>();
    const identity = deferred<PublicUser>();
    state.upload.mockReturnValueOnce(photo.promise);
    state.updateProfile.mockReturnValueOnce(identity.promise);
    state.normalize.mockResolvedValue({
      blob: new Blob(["web-bytes"], { type: "image/jpeg" }),
      mimeType: "image/jpeg",
      width: 8,
      height: 8,
    });

    render(
      <MemoryRouter>
        <Profile />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit profile" }));
    fireEvent.change(screen.getByRole("textbox", { name: /display name/i }), {
      target: { value: "New Name" },
    });

    // Start the photo first and let its upload begin.
    fireEvent.change(screen.getByLabelText("Choose profile photo"), {
      target: { files: [new File(["raw"], "me.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(state.upload).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
    // Give the queued identity work a chance to run; the pending photo must
    // still hold it back.
    await act(async () => {});
    expect(state.updateProfile).not.toHaveBeenCalled();

    await act(async () => {
      photo.resolve({ ...baseUser, avatarUrl: "https://cdn.test/new.jpg" });
    });
    await waitFor(() => expect(state.updateProfile).toHaveBeenCalledTimes(1));

    await act(async () => {
      identity.resolve({
        ...baseUser,
        displayName: "New Name",
        avatarUrl: "https://cdn.test/new.jpg",
      });
    });
    await waitFor(() =>
      expect(state.setUser).toHaveBeenLastCalledWith(
        expect.objectContaining({
          displayName: "New Name",
          avatarUrl: "https://cdn.test/new.jpg",
        }),
      ),
    );
  });
});
