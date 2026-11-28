// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ReactNode } from "react";
import { CLIENT_ERROR_MESSAGES, ClientError, PhotoImportError } from "../utils/clientErrors";

const { navigateMock, publishReportMock, publishReportWithPhotosMock, photo, nativeMedia, announceMock } = vi.hoisted(() => ({
  announceMock: vi.fn(),
  navigateMock: vi.fn(),
  publishReportMock: vi.fn(),
  publishReportWithPhotosMock: vi.fn(),
  photo: {
    isNativeCameraAvailable: vi.fn(() => false),
    // Production normalizeForUpload enforces the upload transport ceiling
    // against the derivative (100 MB source bound, normalize-first): the mock
    // mirrors that edge so the rejection path stays covered. The
    // normalize-first acceptance path is unit-tested in photo.test.ts.
    normalizeForUpload: vi.fn(async (file: File) => {
      if (!file.type.startsWith("image/") && file.type !== "" && file.type !== "application/octet-stream") {
        throw new PhotoImportError(CLIENT_ERROR_MESSAGES.INVALID_PHOTO, "INVALID_PHOTO");
      }
      if (file.size > 8 * 1024 * 1024) throw new PhotoImportError(CLIENT_ERROR_MESSAGES.PHOTO_TOO_LARGE, "PHOTO_TOO_LARGE");
      return file;
    }),
  },
  nativeMedia: {
    chooseNativeImage: vi.fn(),
    chooseNativeImages: vi.fn(),
    importNativeImageUri: vi.fn(),
  },
}));

/** ImportedImage-shaped fixture: only the fields importedImageToFile touches. */
function imported(bytes: Uint8Array | string, opts?: { fileName?: string; motionStillUsed?: boolean }) {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return {
    id: crypto.randomUUID(),
    fileName: opts?.fileName ?? "photo.jpg",
    motionStillUsed: opts?.motionStillUsed ?? false,
    derivative: { bytes: data, mimeType: "image/jpeg", byteLength: data.length, width: 8, height: 8, quality: 0.82 },
  };
}

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" },
  Plugins: { ShortLinkResolver: { resolve: vi.fn() } },
}));
vi.mock("react-router", async () => {
  const { createElement } = await import("react");
  return {
    useNavigate: () => navigateMock,
    Link: ({ to, children }: { to: string; children?: ReactNode }) =>
      createElement("a", { href: to }, children),
  };
});
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "u1", username: "tester" } }) }));
vi.mock("../services/posts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/posts")>();
  return {
    ...actual,
    publishReport: (...args: unknown[]) => publishReportMock(...args),
    publishReportWithPhotos: (...args: unknown[]) => publishReportWithPhotosMock(...args),
  };
});
vi.mock("../services/photo", () => photo);
vi.mock("../components/LiveRegion", () => ({ announce: announceMock }));
vi.mock("../services/media/nativeMedia", () => ({
  chooseNativeImage: nativeMedia.chooseNativeImage,
  chooseNativeImages: nativeMedia.chooseNativeImages,
  importNativeImageUri: nativeMedia.importNativeImageUri,
  // Faithful copy of the production helper (pure): the real module registers
  // the Capacitor plugin at import time, which the web-platform mock lacks.
  importedImageToFile: (item: { fileName?: string; derivative: { bytes: Uint8Array; mimeType: string } }) =>
    new File([item.derivative.bytes.slice()], item.fileName || "photo.jpg", { type: item.derivative.mimeType }),
}));

import { CreateReport } from "./CreateReport";
import { clearDraft, saveDraft } from "../services/reportDraft";
import { clearPhotoStore, stashPhotoFile } from "../services/photoStore";
import { loadDraft } from "../services/reportDraft";
import { todayInputValue } from "../utils/dates";
import * as photoStore from "../services/photoStore";

import { chooseCategory } from "../test-utils/reportCategory";
import { consumeBackIntercept, resetBackInterceptors } from "../components/backNavigation";

/** The discard is destructive, so it asks through the canonical dialog. */
function confirmDiscardDraft() {
  const dialog = screen.getByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: /discard draft/i }));
}

function seedDescription(description: string): void {
  saveDraft({
    type: "LOST",
    title: "",
    description,
    category: "",
    eventDate: todayInputValue(),
    location: { label: "", latitude: null, longitude: null },
    youtubeUrl: "",
    photoId: null,
    photoNativeUri: null,
    photoWebPath: null,
    photoFormat: null,
  }, "u1");
}

function pickFile(file: File) {
  const input = document.querySelector('input[type="file"]');
  if (!input) throw new Error("file input not found");
  fireEvent.change(input, { target: { files: [file] } });
}

beforeEach(() => {
  announceMock.mockReset();
  navigateMock.mockReset();
  publishReportMock.mockReset();
  publishReportWithPhotosMock.mockReset();
  clearDraft();
  clearPhotoStore();
  (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => "blob:preview");
  (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  clearDraft();
  clearPhotoStore();
  resetBackInterceptors();
});

describe("CreateReport", () => {
  it("shows a Lost-specific safety hint by default and a Found-specific one after switching type", async () => {
    render(<CreateReport />);
    expect(await screen.findByText(/Safety tip: post about your own item/i)).toBeTruthy();
    // The composer is its own screen on /report, at the form's reader measure,
    // not a dialog and not the report viewer's 1280px stage.
    const heading = await screen.findByRole("heading", { level: 1, name: "Create report" });
    const taskScreen = heading.closest("section.fb-task-screen");
    expect(taskScreen).toBeTruthy();
    expect(taskScreen?.getAttribute("aria-labelledby")).toBe(heading.id);
    expect(taskScreen?.querySelector(".fb-task-screen-body")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector(".fb-modal-backdrop")).toBeNull();
    const foundBtn = screen.getByRole("radio", { name: /i found something/i });
    fireEvent.click(foundBtn);
    expect(await screen.findByText(/Safety tip: describe what you found and where/i)).toBeTruthy();
    expect(screen.queryByText(/Safety tip: post about your own item/i)).toBeNull();
  });

  it("leaves through the screen's own exit on hardware Back", async () => {
    // A cold link has nothing behind it, so the screen's exit goes home — the
    // destination its own Back control takes.
    window.history.replaceState({}, "", "/");
    render(<CreateReport />);
    await screen.findByRole("heading", { level: 1, name: "Create report" });

    act(() => expect(consumeBackIntercept()).toBe(true));
    expect(navigateMock).toHaveBeenCalledWith("/", { replace: true });
  });

  it("walks back through history when the app has an entry to return to", async () => {
    window.history.replaceState({ idx: 2 }, "", "/");
    try {
      render(<CreateReport />);
      await screen.findByRole("heading", { level: 1, name: "Create report" });

      act(() => expect(consumeBackIntercept()).toBe(true));
      expect(navigateMock).toHaveBeenCalledWith(-1);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("keeps hardware Back on the screen while a publish is in flight", async () => {
    // The outcome is still unknown: the press must move nothing.
    publishReportMock.mockReturnValue(new Promise(() => {}));
    seedDescription("a black phone lost near the library");
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost phone" } });
    await chooseCategory("Electronics");
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    await waitFor(() => expect(publishReportMock).toHaveBeenCalled());

    act(() => expect(consumeBackIntercept()).toBe(true));
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("leaves hardware Back to the open discard question, not the screen", async () => {
    seedDescription("a black phone lost near the library");
    render(<CreateReport />);
    await screen.findByLabelText(/what did you lose/i);
    fireEvent.click(screen.getByRole("button", { name: /discard draft/i }));
    await screen.findByRole("alertdialog");

    // The question's own bridge is topmost: it dismisses, and the screen does
    // not leave with the draft.
    act(() => expect(consumeBackIntercept()).toBe(true));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(navigateMock).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { level: 1, name: "Create report" })).toBeTruthy();
  });

  it("does not offer the generic file picker on native, keeping capture paths in the media pipeline", async () => {
    photo.isNativeCameraAvailable.mockReturnValue(true);
    try {
      render(<CreateReport />);
      const takePhotoBtn = await screen.findByRole("button", { name: /take photo/i });
      expect(takePhotoBtn).toBeTruthy();
      expect(screen.getByRole("button", { name: /choose up to \d+ photos/i })).toBeTruthy();
      expect(document.querySelector('input[type="file"]')).toBeNull();
    } finally {
      photo.isNativeCameraAvailable.mockReturnValue(false);
    }
  });

  it("resets the location picker UI when the draft is discarded", async () => {
    render(<CreateReport />);
    fireEvent.click(screen.getByRole("button", { name: "Enter location" }));
    const locationInput = screen.getByLabelText(/approximate location/i) as HTMLInputElement;
    fireEvent.change(locationInput, { target: { value: "23.810332, 90.412518" } });
    expect(locationInput.value).toBe("23.810332, 90.412518");

    fireEvent.click(screen.getByRole("button", { name: /discard draft/i }));
    confirmDiscardDraft();
    await waitFor(() => expect(locationInput.value).toBe(""));
  });

  it("keeps an exact pin (with its warning) across navigation", async () => {
    const { unmount } = render(<CreateReport />);
    fireEvent.click(screen.getByRole("button", { name: "Enter location" }));
    const locationInput = screen.getByLabelText(/approximate location/i);
    fireEvent.change(locationInput, { target: { value: "23.810332, 90.412518" } });
    // Exact selection moved into the map picker sheet; the form only has one row.
    fireEvent.click(await screen.findByRole("button", { name: /choose on map/i }));
    fireEvent.click(await screen.findByRole("button", { name: /use exact pin/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm location/i }));
    const warning = await screen.findByTestId("exact-warning");
    expect(warning.textContent).toBe("Exact pin will be public");

    unmount();
    render(<CreateReport />);
    expect((await screen.findByTestId("exact-warning")).textContent).toBe("Exact pin will be public");
  });

  it("clears the selected file and preview when the photo is removed", async () => {
    render(<CreateReport />);
    pickFile(new File(["abc"], "p.jpg", { type: "image/jpeg" }));

    await screen.findByRole("button", { name: /remove photo/i });

    fireEvent.click(screen.getByRole("button", { name: /remove photo/i }));

    // Wave B: the tile now exits with a short fade, so presence checks after
    // removal settle through waitFor (same pattern as multiImage/photoGc).
    await waitFor(() => expect(screen.queryByRole("button", { name: /remove photo/i })).toBeNull(), {
      timeout: 3000,
    });
    expect(URL.revokeObjectURL).toHaveBeenCalled();
  });

  it("does not upload when a photo is selected", async () => {
    render(<CreateReport />);
    pickFile(new File(["abc"], "p.jpg", { type: "image/jpeg" }));
    await screen.findByRole("button", { name: /remove photo/i });
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("keeps a selected photo visible and warns when draft-byte storage fails", async () => {
    const persist = vi.spyOn(photoStore, "persistStashedPhotos").mockRejectedValue(new Error("quota"));
    try {
      render(<CreateReport />);
      pickFile(new File(["abc"], "p.jpg", { type: "image/jpeg" }));
      await screen.findByRole("button", { name: /remove photo/i });
      await screen.findByText(/photos could not be saved for draft recovery/i);
      expect(screen.getByRole("img", { name: /photo 1 of/i })).toBeTruthy();
    } finally {
      persist.mockRestore();
    }
  });

  it("shows Saving photos until the retry's durable write confirms", async () => {
    // Every persist fails until the retry is armed: the warning is then
    // deterministic regardless of how many mount-time writes occur. The retry
    // holds its write open so the test can observe the in-flight status: the
    // warning must NOT clear on press — only "Saving photos…" shows — and it
    // clears only after the durable write confirms.
    let fail = true;
    let inFlightSaves = 0;
    let release: ((report: { durable: boolean; warning: null }) => void) | null = null;
    const persist = vi.spyOn(photoStore, "persistStashedPhotos").mockImplementation(() => {
      if (fail) {
        // Tracked so the test can tell a settled save from one still in
        // flight. Accepting the picked photo commits before its persist's
        // pending flag flushes, leaving the retry button briefly visible but
        // doomed ("Saving photos…" is about to replace it). Full-suite worker
        // load stretches that commit-to-effect gap wide enough for a findBy
        // poll to catch the doomed button, so the test must only click once
        // every pre-retry save has settled.
        inFlightSaves += 1;
        return Promise.reject(new Error("quota")).finally(() => {
          inFlightSaves -= 1;
        });
      }
      return new Promise((resolve) => { release = resolve; });
    });
    try {
      render(<CreateReport />);
      pickFile(new File(["abc"], "p.jpg", { type: "image/jpeg" }));
      // The in-flight "Saving photos…" banner shares its words with the
      // "Retry saving photos" button, so a text query alone is ambiguous
      // (and the status role takes no name from contents, so a role+name
      // query can never match it): scope to live-region statuses, which
      // excludes the button.
      const savingStatus = () =>
        Array.from(document.querySelectorAll('[role="status"]')).find((el) =>
          /saving photos/i.test(el.textContent ?? ""),
        ) ?? null;
      await screen.findByRole("img", { name: /photo 1 of/i });
      // The photo must be accepted and its failed save settled before Retry.
      // Recovery and acceptance updates may batch into a single effect, so
      // the number of pre-retry writes is not a user-visible contract.
      // Keep the actual contract: no write or saving banner remains in flight
      // and the retry action is available with the selected photo intact.
      await waitFor(
        () => {
          expect(inFlightSaves).toBe(0);
          expect(screen.getByRole("button", { name: /retry saving photos/i })).toBeTruthy();
          expect(savingStatus()).toBeNull();
        },
        { timeout: 5000 },
      );
      const retryButton = screen.getByRole("button", { name: /retry saving photos/i });
      const beforeRetry = persist.mock.calls.length;
      fail = false;
      fireEvent.click(retryButton);
      // In flight: saving status shows, the failure warning stays hidden, and
      // the session photo is untouched — nothing was cleared optimistically.
      await waitFor(() => expect(savingStatus()).toBeTruthy(), { timeout: 5000 });
      expect(screen.queryByText(/photos could not be saved/i)).toBeNull();
      expect(screen.getByRole("button", { name: /remove photo/i })).toBeTruthy();
      // The retry wrote the same photo set again without reselecting.
      expect(persist.mock.calls.length).toBe(beforeRetry + 1);
      release!({ durable: true, warning: null });
      await waitFor(() => expect(savingStatus()).toBeNull(), { timeout: 5000 });
      expect(screen.queryByText(/photos could not be saved/i)).toBeNull();
    } finally {
      persist.mockRestore();
    }
  });

  it("publishes with the selected photo on submit", async () => {
    publishReportMock.mockResolvedValue("p1");
    seedDescription("a black phone lost near the library");
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost phone" } });
    await chooseCategory("Electronics");
    const file = new File(["abc"], "p.jpg", { type: "image/jpeg" });
    pickFile(file);
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    await waitFor(() => expect(publishReportMock).toHaveBeenCalledWith(expect.objectContaining({ title: "Lost phone" }), file, expect.any(String), expect.any(Function)));
  });

  it("keeps the selected photo when publish fails", async () => {
    publishReportMock.mockRejectedValue(new ClientError("PUBLISH_FAILED"));
    seedDescription("a black phone lost near the library");
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost phone" } });
    await chooseCategory("Electronics");
    pickFile(new File(["abc"], "p.jpg", { type: "image/jpeg" }));
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    await screen.findByText(/could not publish/i);
    expect(screen.getByRole("img", { name: /photo 1 of/i })).toBeTruthy();
  });

  it("blocks publishing while saved photo bytes are still being recovered", async () => {
    let finishRecovery!: () => void;
    const recovery = new Promise<string[]>((resolve) => { finishRecovery = () => resolve([]); });
    const restore = vi.spyOn(photoStore, "restoreStashedPhotos").mockReturnValue(recovery);
    seedDescription("a black phone lost near the library");
    saveDraft({ ...loadDraft("u1")!, title: "Lost phone", category: "Electronics", photoId: "pending", photoIds: ["pending"] }, "u1");
    try {
      render(<CreateReport />);
      expect((screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
      expect(publishReportMock).not.toHaveBeenCalled();
    } finally {
      finishRecovery();
      restore.mockRestore();
    }
  });

  it("keeps draft photo references and blocks publish when recovery fails", async () => {
    const restore = vi.spyOn(photoStore, "restoreStashedPhotos").mockRejectedValue(new Error("IDB unavailable"));
    seedDescription("a black phone lost near the library");
    saveDraft({ ...loadDraft("u1")!, title: "Lost phone", category: "Electronics", photoId: "pending", photoIds: ["pending"] }, "u1");
    try {
      render(<CreateReport />);
      await screen.findByText(/saved photos could not be recovered/i);
      expect(loadDraft("u1")?.photoIds).toEqual(["pending"]);
      expect((screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement).disabled).toBe(true);
      expect(publishReportMock).not.toHaveBeenCalled();
    } finally {
      restore.mockRestore();
    }
  });

  it("does not silently publish a draft whose saved photo bytes are missing", async () => {
    seedDescription("a black phone lost near the library");
    saveDraft({ ...loadDraft("u1")!, title: "Lost phone", category: "Electronics", photoId: "missing", photoIds: ["missing"] }, "u1");
    render(<CreateReport />);
    await screen.findByText(/saved photos could not be recovered/i);
    expect(loadDraft("u1")?.photoIds).toEqual(["missing"]);
    expect((screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("names the failed slot and recovers it on retry", async () => {
    seedDescription("a black phone lost near the library");
    saveDraft({
      ...loadDraft("u1")!,
      title: "Lost phone",
      category: "Electronics",
      photoId: "r1",
      photoIds: ["r1"],
      photoRefs: [{ id: "r1", nativeUri: "content://photo", webPath: "content://photo", format: "jpg" }],
    }, "u1");
    const converted = imported("jpeg-bytes");
    nativeMedia.importNativeImageUri.mockRejectedValueOnce(new Error("revive failed"));
    nativeMedia.importNativeImageUri.mockResolvedValueOnce(converted);
    try {
      render(<CreateReport />);
      // The failure names the slot instead of a bare boolean.
      await screen.findByText(/could not be recovered.*photo 1/i);
      expect((screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement).disabled).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: /retry recovery/i }));
      await waitFor(() =>
        expect((screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement).disabled).toBe(false),
      );
      expect(screen.queryByText(/could not be recovered/i)).toBeNull();
      expect(screen.getByRole("img", { name: /photo 1 of/i })).toBeTruthy();
    } finally {
      nativeMedia.importNativeImageUri.mockReset();
    }
  });

  it("removes unavailable photos with confirmation and keeps the draft text", async () => {
    seedDescription("a black phone lost near the library");
    saveDraft({
      ...loadDraft("u1")!,
      title: "Lost phone",
      category: "Electronics",
      photoId: "gone",
      photoIds: ["gone"],
    }, "u1");
    render(<CreateReport />);
    await screen.findByText(/could not be recovered.*photo 1/i);

    fireEvent.click(screen.getByRole("button", { name: /remove unavailable and continue/i }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Photo 1");
    fireEvent.click(within(dialog).getByRole("button", { name: /remove photos/i }));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement).disabled).toBe(false),
    );
    // Pruned from the persisted draft; the text survives for the new attempt.
    await waitFor(() => expect(loadDraft("u1")?.photoIds).toEqual([]));
    expect(loadDraft("u1")?.title).toBe("Lost phone");
    expect(screen.queryByText(/could not be recovered/i)).toBeNull();
  });

  it("keeps mixed-success conversions when the middle photo fails, then publishes the survivors", async () => {
    publishReportWithPhotosMock.mockResolvedValue("p3");
    saveDraft({
      type: "LOST",
      title: "Lost camera",
      description: "a black camera lost near the library entrance",
      category: "Cameras & Photography",
      eventDate: todayInputValue(),
      location: { label: "", latitude: null, longitude: null },
      youtubeUrl: "",
      photoId: "p1",
      photoNativeUri: null,
      photoWebPath: null,
      photoFormat: null,
      photoIds: ["p1", "p2", "p3"],
      photoRefs: [
        { id: "p1", nativeUri: "content://p1", webPath: "content://p1", format: "jpg" },
        { id: "p2", nativeUri: "content://p2", webPath: "content://p2", format: "jpg" },
        { id: "p3", nativeUri: "content://p3", webPath: "content://p3", format: "jpg" },
      ],
    }, "u1");
    nativeMedia.importNativeImageUri.mockImplementation(async (uri: string) => {
      if (uri === "content://p2") throw new Error("revive failed");
      return imported(uri === "content://p1" ? "one-bytes" : "three-bytes");
    });
    try {
      render(<CreateReport />);
      // Only the middle slot failed — and it is named, not a bare boolean.
      await screen.findByText(/could not be recovered.*photo 2/i);
      // The successful conversions are already committed, not dropped.
      expect(screen.getByRole("img", { name: /photo 1 of 2/i })).toBeTruthy();
      expect(screen.getByRole("img", { name: /photo 2 of 2/i })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: /remove unavailable and continue/i }));
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /remove photos/i }));
      await waitFor(() =>
        expect((screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement).disabled).toBe(false),
      );
      // Survivors keep original ids and draft order; the failed slot is pruned.
      await waitFor(() => expect(loadDraft("u1")?.photoIds).toEqual(["p1", "p3"]));

      fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
      await waitFor(() => expect(publishReportWithPhotosMock).toHaveBeenCalled());
      const files = publishReportWithPhotosMock.mock.calls[0]![1] as File[];
      expect(files).toHaveLength(2);
      expect(await files[0]!.text()).toBe("one-bytes");
      expect(await files[1]!.text()).toBe("three-bytes");
    } finally {
      nativeMedia.importNativeImageUri.mockReset();
    }
  });

  it("photo-only draft with an unavailable photo can still be discarded", async () => {
    saveDraft({
      type: "LOST",
      title: "",
      description: "",
      category: "",
      eventDate: todayInputValue(),
      location: { label: "", latitude: null, longitude: null },
      youtubeUrl: "",
      photoId: "gone",
      photoNativeUri: null,
      photoWebPath: null,
      photoFormat: null,
      photoIds: ["gone"],
    }, "u1");
    {
      render(<CreateReport />);
      await screen.findByText(/could not be recovered/i);
      // No text at all: the old guard returned early and wedged the screen.
      fireEvent.click(screen.getByRole("button", { name: /discard draft/i }));
      expect(screen.getByRole("alertdialog").textContent).toMatch(/discard this report/i);
      confirmDiscardDraft();
      await waitFor(() => expect(screen.queryByText(/could not be recovered/i)).toBeNull());
      // The unavailable slot is gone; only the (pre-existing) empty draft
      // shell remains, which loads as a blank form.
      expect(loadDraft("u1")?.photoIds).toEqual([]);
    }
  });

  it("a later unreadable web file never starves a valid one behind it", async () => {
    seedDescription("a black phone lost near the library");
    render(<CreateReport />);
    const bad = new File(["nope"], "notes.txt", { type: "text/plain" });
    const good = new File([new Uint8Array([255, 216, 255, 217])], "ok.jpg", { type: "image/jpeg" });
    const input = document.querySelector('input[type="file"]');
    if (!input) throw new Error("file input not found");
    fireEvent.change(input, { target: { files: [bad, good] } });
    // Sequential validation: the valid JPEG is accepted despite the bad first file.
    await screen.findByRole("img", { name: /photo 1 of 1/i });
    expect(screen.getByText(/unreadable/i)).toBeTruthy();
  });

  it("names each failed web file with its own reason", async () => {
    seedDescription("a black phone lost near the library");
    render(<CreateReport />);
    const notImage = new File(["nope"], "notes.txt", { type: "text/plain" });
    const tooBig = new File([new Uint8Array(9 * 1024 * 1024)], "huge.jpg", { type: "image/jpeg" });
    const input = document.querySelector('input[type="file"]');
    if (!input) throw new Error("file input not found");
    fireEvent.change(input, { target: { files: [notImage, tooBig] } });
    // Both filenames appear with their distinct reasons — not one generic
    // message describing only the last failure.
    await screen.findByText(/notes\.txt:.*doesn't look like a photo/i);
    expect(screen.getByText(/huge\.jpg:.*still too large after preparing/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /remove photo/i })).toBeNull();
  });

  it("discard draft after a failed recovery leaves a working empty form", async () => {
    seedDescription("a black phone lost near the library");
    saveDraft({
      ...loadDraft("u1")!,
      title: "Lost phone",
      category: "Electronics",
      photoId: "gone",
      photoIds: ["gone"],
    }, "u1");
    render(<CreateReport />);
    await screen.findByText(/could not be recovered/i);
    expect((screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /discard draft/i }));
    confirmDiscardDraft();
    await waitFor(() => expect(screen.queryByText(/could not be recovered/i)).toBeNull());
    // Recovery gate resolved: a completely new report can be started.
    expect((screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText(/what did you lose/i) as HTMLInputElement).value).toBe("");
  });

  it("previews converted bytes instead of the original HEIC picker URL", async () => {
    seedDescription("a black phone lost near the library");
    saveDraft({
      ...loadDraft("u1")!,
      title: "Lost phone",
      category: "Electronics",
      photoId: "h1",
      photoIds: ["h1"],
      photoRefs: [{ id: "h1", nativeUri: "content://heic-photo", webPath: "content://heic-photo", format: "heic" }],
    }, "u1");
    nativeMedia.importNativeImageUri.mockResolvedValueOnce(imported("jpeg-bytes"));
    try {
      render(<CreateReport />);
      const img = await screen.findByRole("img", { name: /photo 1 of/i });
      // The WebView may not render HEIC: the thumbnail must be the converted
      // JPEG object URL, never the original HEIC resource.
      expect(img.getAttribute("src")).toBe("blob:preview");
    } finally {
      nativeMedia.importNativeImageUri.mockReset();
    }
  });

  it("allows manual category selection without AI", async () => {
    publishReportMock.mockResolvedValue("p1");
    seedDescription("house keys on a blue lanyard");
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost keys" } });
    await chooseCategory("Keys");
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    await waitFor(() => expect(publishReportMock).toHaveBeenCalledWith(expect.objectContaining({ category: "Keys" }), null, expect.any(String), expect.any(Function)));
  });

  it("keeps the photo uploadable across navigation (draft restore)", async () => {
    publishReportMock.mockResolvedValue("p1");
    seedDescription("a black phone lost near the library");
    const { unmount } = render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost phone" } });
    await chooseCategory("Electronics");
    const file = new File(["abc"], "p.jpg", { type: "image/jpeg" });
    pickFile(file);
    await screen.findByRole("button", { name: /remove photo/i });

    // Simulate leaving to Offline AI and coming back.
    unmount();
    render(<CreateReport />);
    expect(screen.getByRole("img", { name: /photo 1 of/i })).toBeTruthy();

    await waitFor(() => expect((screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement).disabled).toBe(false));

    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    await waitFor(() =>
      expect(publishReportMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Lost phone" }),
        expect.any(File),
        expect.any(String),
        expect.any(Function),
      ),
    );
  });

  it("surfaces a friendly error when native capture fails", async () => {
    photo.isNativeCameraAvailable.mockReturnValue(true);
    nativeMedia.chooseNativeImage.mockRejectedValue(new ClientError("CAMERA_UNAVAILABLE"));
    try {
      render(<CreateReport />);
      fireEvent.click(await screen.findByRole("button", { name: /take photo/i }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(/camera busy/i);
    } finally {
      photo.isNativeCameraAvailable.mockReturnValue(false);
      nativeMedia.chooseNativeImage.mockReset();
    }
  });

  it("never adds a sixth photo when native captures resolve together", async () => {
    photo.isNativeCameraAvailable.mockReturnValue(true);
    nativeMedia.chooseNativeImage.mockImplementation(async () => imported(crypto.randomUUID()));
    try {
      render(<CreateReport />);
      const capture = await screen.findByRole("button", { name: /take photo/i });
      for (let i = 0; i < 6; i++) fireEvent.click(capture);
      // Six serialized captures (conversion + hash + render each) exceed the
      // default 1s waitFor budget under full-suite worker load.
      await waitFor(
        () => expect(screen.getAllByTestId("report-photo-slide")).toHaveLength(5),
        { timeout: 5000 },
      );
      expect(screen.getAllByTestId("report-photo-slide")).toHaveLength(5);
    } finally {
      photo.isNativeCameraAvailable.mockReturnValue(false);
      nativeMedia.chooseNativeImage.mockReset();
    }
  });

  it("rejects an exact-byte duplicate between two native camera captures", async () => {
    photo.isNativeCameraAvailable.mockReturnValue(true);
    nativeMedia.chooseNativeImage.mockResolvedValue(imported("same-still"));
    try {
      render(<CreateReport />);
      const capture = await screen.findByRole("button", { name: /take photo/i });
      fireEvent.click(capture);
      await screen.findByRole("button", { name: /remove photo/i });
      fireEvent.click(capture);
      await screen.findByText(/already selected/i);
      expect(screen.getAllByTestId("report-photo-slide")).toHaveLength(1);
    } finally {
      photo.isNativeCameraAvailable.mockReturnValue(false);
      nativeMedia.chooseNativeImage.mockReset();
    }
  });

  it("rejects an oversized native capture before it can be published", async () => {
    photo.isNativeCameraAvailable.mockReturnValue(true);
    nativeMedia.chooseNativeImage.mockResolvedValue(imported(new Uint8Array(8 * 1024 * 1024 + 1), { fileName: "large.jpg" }));
    try {
      render(<CreateReport />);
      fireEvent.click(screen.getByRole("button", { name: /take photo/i }));
      await screen.findByText(/too large/i);
      expect(screen.queryByRole("button", { name: /remove photo/i })).toBeNull();
    } finally {
      photo.isNativeCameraAvailable.mockReturnValue(false);
      nativeMedia.chooseNativeImage.mockReset();
    }
  });

  it("does not let an invalid gallery item consume one of the five photo slots", async () => {
    photo.isNativeCameraAvailable.mockReturnValue(true);
    nativeMedia.chooseNativeImages.mockResolvedValue(Array.from({ length: 6 }, (_, i) => `content://media/${i}`));
    nativeMedia.importNativeImageUri.mockImplementation(async (uri: string) => uri.endsWith("/0")
      ? imported(new Uint8Array(8 * 1024 * 1024 + 1), { fileName: "0.jpg" })
      : imported(uri));
    try {
      render(<CreateReport />);
      fireEvent.click(screen.getByRole("button", { name: /choose up to/i }));
      // The oversized first item is rejected with an alert and must not
      // consume one of the five slots...
      await screen.findByText(/still too large after preparing/i, undefined, { timeout: 5000 });
      // ...while all five valid items still fill the lane. The six-item batch
      // (native conversion + SHA-256 + re-render per item) exceeds the default
      // 1s waitFor budget under full-suite worker load, so allow headroom.
      await waitFor(
        () => expect(screen.getAllByTestId("report-photo-slide")).toHaveLength(5),
        { timeout: 5000 },
      );
    } finally {
      photo.isNativeCameraAvailable.mockReturnValue(false);
      nativeMedia.chooseNativeImages.mockReset();
      nativeMedia.importNativeImageUri.mockReset();
    }
  });

  it("rejects a camera capture matching a previously chosen gallery photo", async () => {
    photo.isNativeCameraAvailable.mockReturnValue(true);
    nativeMedia.chooseNativeImages.mockResolvedValue(["content://media/gallery"]);
    nativeMedia.importNativeImageUri.mockResolvedValue(imported("same"));
    nativeMedia.chooseNativeImage.mockResolvedValue(imported("same"));
    try {
      render(<CreateReport />);
      fireEvent.click(await screen.findByRole("button", { name: /choose up to/i }));
      await screen.findByRole("button", { name: /remove photo/i });
      fireEvent.click(screen.getByRole("button", { name: /take photo/i }));
      await screen.findByText(/already selected/i);
      expect(screen.getAllByTestId("report-photo-slide")).toHaveLength(1);
    } finally {
      photo.isNativeCameraAvailable.mockReturnValue(false);
      nativeMedia.chooseNativeImage.mockReset();
      nativeMedia.chooseNativeImages.mockReset();
      nativeMedia.importNativeImageUri.mockReset();
    }
  });

  it("rejects a native capture matching a web-selected photo while hashing is queued", async () => {
    nativeMedia.chooseNativeImage.mockResolvedValue(imported("same"));
    try {
      render(<CreateReport />);
      pickFile(new File(["same"], "gallery.jpg", { type: "image/jpeg" }));
      photo.isNativeCameraAvailable.mockReturnValue(true);
      fireEvent.click(screen.getByRole("button", { name: /take photo/i }));
      await screen.findByText(/already selected/i);
      expect(screen.getAllByTestId("report-photo-slide")).toHaveLength(1);
    } finally {
      photo.isNativeCameraAvailable.mockReturnValue(false);
      nativeMedia.chooseNativeImage.mockReset();
    }
  });

  it("rejects a camera capture matching a restored draft photo", async () => {
    photo.isNativeCameraAvailable.mockReturnValue(true);
    nativeMedia.chooseNativeImage.mockResolvedValue(imported("same"));
    const id = stashPhotoFile(new File(["same"], "draft.jpg", { type: "image/jpeg" }), { accountId: "u1" });
    seedDescription("the restored photo");
    saveDraft({ ...loadDraft("u1")!, photoId: id, photoIds: [id] }, "u1");
    try {
      render(<CreateReport />);
      await screen.findByRole("button", { name: /remove photo/i });
      await waitFor(() => expect(screen.getByRole("button", { name: /take photo/i }).getAttribute("aria-disabled")).toBe("false"));
      fireEvent.click(screen.getByRole("button", { name: /take photo/i }));
      await screen.findByText(/already selected/i);
      expect(screen.getAllByTestId("report-photo-slide")).toHaveLength(1);
    } finally {
      photo.isNativeCameraAvailable.mockReturnValue(false);
      nativeMedia.chooseNativeImage.mockReset();
    }
  });

  it("requires a date before publishing", async () => {
    publishReportMock.mockResolvedValue("p1");
    saveDraft({
      type: "LOST",
      title: "",
      description: "a black phone lost near the library",
      category: "",
      eventDate: "",
      location: { label: "", latitude: null, longitude: null },
      youtubeUrl: "",
      photoId: null,
      photoNativeUri: null,
      photoWebPath: null,
      photoFormat: null,
    }, "u1");
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost phone" } });
    await chooseCategory("Electronics");
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    expect(await screen.findByText(/choose a date/i)).toBeTruthy();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("rejects non-image files before upload", async () => {
    render(<CreateReport />);
    pickFile(new File(["abc"], "notes.txt", { type: "text/plain" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/photo/i);
    expect(screen.queryByRole("button", { name: /remove photo/i })).toBeNull();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("rejects oversized images before upload", async () => {
    render(<CreateReport />);
    const big = new File([new Uint8Array(9 * 1024 * 1024)], "big.jpg", { type: "image/jpeg" });
    pickFile(big);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/too large|8 mb/i);
    expect(screen.queryByRole("button", { name: /remove photo/i })).toBeNull();
  });

  it("warns when the link is not a YouTube URL", async () => {
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/youtube link/i), { target: { value: "https://example.com/video" } });
    expect(await screen.findByText(/doesn't look like a youtube link/i)).toBeTruthy();
  });

  it("focuses the validation summary and retains field errors on invalid publish", async () => {
    seedDescription("a black phone lost near the library");
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Ab" } });
    await chooseCategory("Electronics");
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    const summary = await screen.findByText("Fix the highlighted fields before publishing.");
    await waitFor(() => expect(document.activeElement).toBe(summary));
    expect(announceMock).toHaveBeenCalledWith("Fix the highlighted fields before publishing.");
    expect(screen.getByText(/title must be at least 3 characters/i)).toBeTruthy();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it.each(["pending", "failed"])("autosaves text and preserves photo references while recovery is %s", async (state) => {
    const refs = [{ id: "pending", nativeUri: "content://photo", webPath: "content://photo", format: "jpg" }];
    const restore = vi.spyOn(photoStore, "restoreStashedPhotos").mockImplementation(() =>
      state === "pending" ? new Promise<string[]>(() => {}) : Promise.reject(new Error("offline")),
    );
    try {
      seedDescription("a black phone lost near the library");
      saveDraft({ ...loadDraft("u1")!, photoId: "pending", photoIds: ["pending"], photoRefs: refs }, "u1");
      render(<CreateReport />);
      if (state === "failed") await screen.findByText(/saved photos could not be recovered/i);
      fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Edited during recovery" } });
      await waitFor(() => expect(loadDraft("u1")?.title).toBe("Edited during recovery"));
      expect(loadDraft("u1")?.photoIds).toEqual(["pending"]);
      expect(loadDraft("u1")?.photoRefs).toEqual(refs);
    } finally {
      restore.mockRestore();
    }
  });

  // Validation alignment tests (W6 #17)
  it("rejects title shorter than 3 characters", async () => {
    publishReportMock.mockResolvedValue("p1");
    seedDescription("a black phone lost near the library");
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Ab" } });
    await chooseCategory("Electronics");
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    expect(await screen.findByText(/title must be at least 3 characters/i)).toBeTruthy();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("rejects title longer than 120 characters", async () => {
    publishReportMock.mockResolvedValue("p1");
    seedDescription("a black phone lost near the library");
    render(<CreateReport />);
    const longTitle = "A".repeat(121);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: longTitle } });
    await chooseCategory("Electronics");
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    expect(await screen.findByText(/title must be at most 120 characters/i)).toBeTruthy();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("rejects description shorter than 10 characters", async () => {
    publishReportMock.mockResolvedValue("p1");
    seedDescription("short");
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost phone" } });
    await chooseCategory("Electronics");
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    expect(await screen.findByText(/description must be at least 10 characters/i)).toBeTruthy();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("rejects description longer than 3000 characters", async () => {
    publishReportMock.mockResolvedValue("p1");
    const longDesc = "A".repeat(3001);
    seedDescription(longDesc);
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost phone" } });
    await chooseCategory("Electronics");
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    expect(await screen.findByText(/description must be at most 3000 characters/i)).toBeTruthy();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("rejects location label longer than 200 characters", async () => {
    publishReportMock.mockResolvedValue("p1");
    seedDescription("a black phone lost near the library");
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost phone" } });
    await chooseCategory("Electronics");
    const longLocation = "A".repeat(201);
    fireEvent.click(screen.getByRole("button", { name: "Enter location" }));
    const locationInput = screen.getByLabelText(/approximate location/i) as HTMLInputElement;
    fireEvent.change(locationInput, { target: { value: longLocation } });
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    expect(await screen.findByText(/location label is too long/i)).toBeTruthy();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("rejects invalid YouTube URLs (non-YouTube hosts)", async () => {
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/youtube link/i), { target: { value: "https://vimeo.com/123456" } });
    expect(await screen.findByText(/doesn't look like a youtube link/i)).toBeTruthy();
  });

  it("accepts valid YouTube URL formats", async () => {
    render(<CreateReport />);
    const validUrls = [
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://youtube.com/watch?v=dQw4w9WgXcQ",
      "https://youtu.be/dQw4w9WgXcQ",
      "https://www.youtube.com/embed/dQw4w9WgXcQ",
      "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    ];
    for (const url of validUrls) {
      fireEvent.change(screen.getByLabelText(/youtube link/i), { target: { value: url } });
      expect(screen.queryByText(/doesn't look like a youtube link/i)).toBeNull();
    }
  });

  it("rejects invalid calendar dates when set programmatically (e.g., from draft)", async () => {
    publishReportMock.mockResolvedValue("p1");
    // Save a draft with an invalid date
    const { saveDraft } = await import("../services/reportDraft");
    saveDraft({
      type: "LOST",
      title: "Lost phone",
      description: "a black phone lost near the library",
      category: "Electronics",
      eventDate: "2026-02-30", // Invalid date
      location: { label: "", latitude: null, longitude: null },
      youtubeUrl: "",
      photoId: null,
      photoNativeUri: null,
      photoWebPath: null,
      photoFormat: null,
    }, "u1");
    render(<CreateReport />);
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    expect(await screen.findByText(/choose a valid date/i)).toBeTruthy();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("publishes a cutover category restored from a draft", async () => {
    publishReportMock.mockResolvedValue("p1");
    const { saveDraft } = await import("../services/reportDraft");
    saveDraft({
      type: "LOST",
      title: "Lost phone",
      description: "a black phone lost near the library",
      category: "Phones & Tablets",
      eventDate: todayInputValue(),
      location: { label: "", latitude: null, longitude: null },
      youtubeUrl: "",
      photoId: null,
      photoNativeUri: null,
      photoWebPath: null,
      photoFormat: null,
    }, "u1");
    render(<CreateReport />);
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    await waitFor(() =>
      expect(publishReportMock).toHaveBeenCalledWith(
        expect.objectContaining({ category: "Phones & Tablets" }),
        null,
        expect.any(String),
        expect.any(Function),
      ),
    );
  });

  it("still drops an unknown category restored from a corrupt draft", async () => {
    publishReportMock.mockResolvedValue("p1");
    const { saveDraft } = await import("../services/reportDraft");
    saveDraft({
      type: "LOST",
      title: "Lost phone",
      description: "a black phone lost near the library",
      category: "Spaceships" as never,
      eventDate: todayInputValue(),
      location: { label: "", latitude: null, longitude: null },
      youtubeUrl: "",
      photoId: null,
      photoNativeUri: null,
      photoWebPath: null,
      photoFormat: null,
    }, "u1");
    render(<CreateReport />);
    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    expect(await screen.findByText("Choose a category.")).toBeTruthy();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  // Blob lifecycle tests (W6 #16)
  it("revokes blob URL on unmount but keeps stashed File", async () => {
    const { unmount } = render(<CreateReport />);
    pickFile(new File(["abc"], "p.jpg", { type: "image/jpeg" }));
    await screen.findByRole("button", { name: /remove photo/i });
    expect(URL.createObjectURL).toHaveBeenCalled();

    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalled();

    // Remount should recreate blob URL from stashed File
    render(<CreateReport />);
    expect(screen.getByRole("img", { name: /photo 1 of/i })).toBeTruthy();
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
  });

  it("replaces photo: revokes old blob and removes old stashed File", async () => {
    render(<CreateReport />);
    pickFile(new File(["abc"], "p1.jpg", { type: "image/jpeg" }));
    await screen.findByRole("button", { name: /remove photo/i });
    const firstRevokeCount = (URL.revokeObjectURL as Mock).mock.calls.length;

    // Remove the first photo, then pick a new one
    fireEvent.click(screen.getByRole("button", { name: /remove photo/i }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /remove photo/i })).toBeNull());

    pickFile(new File(["def"], "p2.jpg", { type: "image/jpeg" }));
    await screen.findByRole("button", { name: /remove photo/i });

    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(firstRevokeCount + 1);
  });

  it("discard draft: revokes blob and removes stashed File", async () => {
    render(<CreateReport />);
    pickFile(new File(["abc"], "p.jpg", { type: "image/jpeg" }));
    await screen.findByRole("button", { name: /remove photo/i });

    fireEvent.click(screen.getByRole("button", { name: /discard draft/i }));
    confirmDiscardDraft();
    await waitFor(() => expect(screen.queryByRole("button", { name: /remove photo/i })).toBeNull());

    expect(URL.revokeObjectURL).toHaveBeenCalled();
  });

  it("publish: revokes blob and removes stashed File", async () => {
    publishReportMock.mockResolvedValue("p1");
    seedDescription("a black phone lost near the library");
    render(<CreateReport />);
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost phone" } });
    await chooseCategory("Electronics");
    pickFile(new File(["abc"], "p.jpg", { type: "image/jpeg" }));
    await screen.findByRole("button", { name: /remove photo/i });

    fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
    await waitFor(() => expect(publishReportMock).toHaveBeenCalled());

    expect(URL.revokeObjectURL).toHaveBeenCalled();
  });
});
