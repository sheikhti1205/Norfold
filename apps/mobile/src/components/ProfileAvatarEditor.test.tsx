// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicUser } from "@norfold/shared";

const {
  mockSetUser,
  mockUser,
  mockUploadAvatar,
  mockRemoveAvatar,
  mockNormalizeImage,
  mockChooseNativeImage,
  mockIsNativeAvailable,
} = vi.hoisted(() => ({
  mockSetUser: vi.fn(),
  mockUser: { value: null as PublicUser | null },
  mockUploadAvatar: vi.fn(),
  mockRemoveAvatar: vi.fn(),
  mockNormalizeImage: vi.fn(),
  mockChooseNativeImage: vi.fn(),
  mockIsNativeAvailable: vi.fn(),
}));

vi.mock("../auth", () => ({
  useAuth: () => ({ user: mockUser.value, setUser: mockSetUser }),
}));
vi.mock("../services/avatar", () => ({
  uploadAvatar: (...args: unknown[]) => mockUploadAvatar(...args),
  removeAvatar: (...args: unknown[]) => mockRemoveAvatar(...args),
}));
vi.mock("../services/image", () => ({
  normalizeImage: (...args: unknown[]) => mockNormalizeImage(...args),
}));
vi.mock("../services/media/nativeMedia", () => ({
  chooseNativeImage: (...args: unknown[]) => mockChooseNativeImage(...args),
  isNativeMediaIntakeAvailable: () => mockIsNativeAvailable(),
}));

import { ProfileAvatarEditor } from "./ProfileAvatarEditor";

const baseUser: PublicUser = {
  id: "u1",
  username: "tester",
  email: "tester@example.com",
  phone: "+8801812345678",
  emailVerified: true,
  phoneVerified: false,
  avatarUrl: null,
  displayName: "Tester",
  bio: null,
  locationLabel: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const originalUrlMethods = {
  create: Object.getOwnPropertyDescriptor(URL, "createObjectURL"),
  revoke: Object.getOwnPropertyDescriptor(URL, "revokeObjectURL"),
};

function restoreUrlMethods() {
  if (originalUrlMethods.create) Object.defineProperty(URL, "createObjectURL", originalUrlMethods.create);
  else Reflect.deleteProperty(URL, "createObjectURL");
  if (originalUrlMethods.revoke) Object.defineProperty(URL, "revokeObjectURL", originalUrlMethods.revoke);
  else Reflect.deleteProperty(URL, "revokeObjectURL");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Mirrors the Profile subscription: a new account is a new editor lifetime. */
function KeyedEditor() {
  return <ProfileAvatarEditor key={mockUser.value?.id ?? "none"} />;
}

afterEach(() => {
  cleanup();
  restoreUrlMethods();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockUser.value = { ...baseUser };
  mockIsNativeAvailable.mockReturnValue(false);
  mockUploadAvatar.mockResolvedValue({ ...baseUser, avatarUrl: "https://cdn.test/new.jpg" });
  mockRemoveAvatar.mockResolvedValue({ ...baseUser, avatarUrl: null });
  mockNormalizeImage.mockResolvedValue({
    blob: new Blob(["web-bytes"], { type: "image/jpeg" }),
    mimeType: "image/jpeg",
    width: 100,
    height: 100,
  });
  mockChooseNativeImage.mockResolvedValue(null);
});

describe("ProfileAvatarEditor", () => {
  it("renders the portrait with an add affordance when there is no photo", () => {
    render(<ProfileAvatarEditor />);

    expect(screen.getByTestId("user-avatar")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add profile photo" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove photo" })).toBeNull();
  });

  it("renders change and remove affordances when a photo exists", () => {
    mockUser.value = { ...baseUser, avatarUrl: "https://cdn.test/old.jpg" };
    render(<ProfileAvatarEditor />);

    const img = screen.getByTestId("user-avatar").querySelector("img") as HTMLImageElement;
    expect(img.src).toBe("https://cdn.test/old.jpg");
    expect(screen.getByRole("button", { name: "Change profile photo" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove photo" })).toBeTruthy();
  });

  it("uploads a picked web file through the canonical normalizer and refreshes the user", async () => {
    render(<ProfileAvatarEditor />);
    const file = new File(["raw"], "me.png", { type: "image/png" });

    fireEvent.change(screen.getByLabelText("Choose profile photo"), { target: { files: [file] } });

    await waitFor(() => expect(mockNormalizeImage).toHaveBeenCalledWith(file));
    await waitFor(() =>
      expect(mockUploadAvatar).toHaveBeenCalledWith(
        { blob: expect.any(Blob), mimeType: "image/jpeg", fileName: "me.png" },
        null,
      ),
    );
    await waitFor(() =>
      expect(mockSetUser).toHaveBeenCalledWith({ ...baseUser, avatarUrl: "https://cdn.test/new.jpg" }),
    );
    expect((await screen.findByRole("status")).textContent).toMatch(/profile photo updated/i);
  });

  it("previews the chosen photo beside the portrait while the upload runs", async () => {
    const create = vi.fn(() => "blob:preview-1");
    const revoke = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: create });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revoke });
    let resolveUpload!: (value: PublicUser) => void;
    mockUploadAvatar.mockReturnValueOnce(new Promise<PublicUser>((resolve) => { resolveUpload = resolve; }));

    render(<ProfileAvatarEditor />);
    const file = new File(["raw"], "me.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("Choose profile photo"), { target: { files: [file] } });

    await waitFor(() => expect(create).toHaveBeenCalledWith(file));
    const img = screen.getByTestId("user-avatar").querySelector("img") as HTMLImageElement;
    expect(img?.src).toBe("blob:preview-1");

    await act(async () => {
      resolveUpload({ ...baseUser, avatarUrl: "https://cdn.test/new.jpg" });
    });
    await waitFor(() => expect(mockSetUser).toHaveBeenCalled());
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:preview-1"));
  });

  it("uploads the native derivative on Android and passes the previous URL for cleanup", async () => {
    mockIsNativeAvailable.mockReturnValue(true);
    mockUser.value = { ...baseUser, avatarUrl: "https://cdn.test/old.jpg" };
    const derivative = new Uint8Array([1, 2, 3]);
    mockChooseNativeImage.mockResolvedValue({
      id: "img_1",
      fileName: "avatar.jpg",
      derivative: { bytes: derivative, mimeType: "image/jpeg", byteLength: 3, width: 8, height: 8, quality: 0.82 },
    });
    render(<ProfileAvatarEditor />);

    fireEvent.click(screen.getByRole("button", { name: "Change profile photo" }));

    await waitFor(() => expect(mockChooseNativeImage).toHaveBeenCalledWith({ source: "photos", fileName: "avatar.jpg" }));
    await waitFor(() =>
      expect(mockUploadAvatar).toHaveBeenCalledWith(
        { blob: expect.any(Blob), mimeType: "image/jpeg", fileName: "avatar.jpg" },
        "https://cdn.test/old.jpg",
      ),
    );
    expect(mockNormalizeImage).not.toHaveBeenCalled();
  });

  it("treats native picker cancellation as no change (never an error)", async () => {
    mockIsNativeAvailable.mockReturnValue(true);
    mockChooseNativeImage.mockResolvedValue(null);
    render(<ProfileAvatarEditor />);

    fireEvent.click(screen.getByRole("button", { name: "Add profile photo" }));

    await waitFor(() => expect(mockChooseNativeImage).toHaveBeenCalledTimes(1));
    // Settles without uploading and without an error.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Add profile photo" }).hasAttribute("disabled")).toBe(false),
    );
    expect(mockUploadAvatar).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("removes the photo and refreshes the user", async () => {
    mockUser.value = { ...baseUser, avatarUrl: "https://cdn.test/old.jpg" };
    render(<ProfileAvatarEditor />);

    fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));

    await waitFor(() => expect(mockRemoveAvatar).toHaveBeenCalledWith("https://cdn.test/old.jpg"));
    await waitFor(() => expect(mockSetUser).toHaveBeenCalledWith({ ...baseUser, avatarUrl: null }));
    expect((await screen.findByRole("status")).textContent).toMatch(/profile photo removed/i);
  });

  it("keeps the previous avatar and shows one human message when upload fails", async () => {
    mockUploadAvatar.mockRejectedValue(new Error("Could not upload your photo. Check your connection and try again."));
    render(<ProfileAvatarEditor />);
    const file = new File(["raw"], "me.jpg", { type: "image/jpeg" });

    fireEvent.change(screen.getByLabelText("Choose profile photo"), { target: { files: [file] } });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/could not upload/i);
    expect(mockSetUser).not.toHaveBeenCalled();
  });

  it("does not upload or publish when the account changes while the picker is open", async () => {
    mockIsNativeAvailable.mockReturnValue(true);
    const picker = deferred<{
      id: string;
      fileName: string;
      derivative: { bytes: Uint8Array; mimeType: string };
    }>();
    mockChooseNativeImage.mockReturnValueOnce(picker.promise);
    const view = render(<KeyedEditor />);

    fireEvent.click(screen.getByRole("button", { name: "Add profile photo" }));
    await waitFor(() => expect(mockChooseNativeImage).toHaveBeenCalledTimes(1));

    // A new account is a new editor lifetime; the first instance is unmounted
    // while its picker promise is still pending.
    mockUser.value = { ...baseUser, id: "u2", username: "other" };
    view.rerender(<KeyedEditor />);

    await act(async () => {
      picker.resolve({
        id: "img_1",
        fileName: "avatar.jpg",
        derivative: { bytes: new Uint8Array([1, 2, 3]), mimeType: "image/jpeg" },
      });
    });

    expect(mockUploadAvatar).not.toHaveBeenCalled();
    expect(mockSetUser).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not upload or publish when the account changes during normalization", async () => {
    const normalize = deferred<{ blob: Blob; mimeType: string; width: number; height: number }>();
    mockNormalizeImage.mockReturnValueOnce(normalize.promise);
    const view = render(<KeyedEditor />);

    const file = new File(["raw"], "me.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("Choose profile photo"), { target: { files: [file] } });
    await waitFor(() => expect(mockNormalizeImage).toHaveBeenCalledTimes(1));

    mockUser.value = { ...baseUser, id: "u2", username: "other" };
    view.rerender(<KeyedEditor />);

    await act(async () => {
      normalize.resolve({
        blob: new Blob(["web-bytes"], { type: "image/jpeg" }),
        mimeType: "image/jpeg",
        width: 8,
        height: 8,
      });
    });

    expect(mockUploadAvatar).not.toHaveBeenCalled();
    expect(mockSetUser).not.toHaveBeenCalled();
  });

  it("does not publish a removal that finishes after the account changed", async () => {
    mockUser.value = { ...baseUser, avatarUrl: "https://cdn.test/old.jpg" };
    const removal = deferred<PublicUser>();
    mockRemoveAvatar.mockReturnValueOnce(removal.promise);
    const view = render(<KeyedEditor />);

    fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));
    await waitFor(() => expect(mockRemoveAvatar).toHaveBeenCalledTimes(1));

    mockUser.value = { ...baseUser, id: "u2", username: "other", avatarUrl: null };
    view.rerender(<KeyedEditor />);

    await act(async () => {
      removal.resolve({ ...baseUser, avatarUrl: null });
    });

    expect(mockSetUser).not.toHaveBeenCalled();
  });
});
