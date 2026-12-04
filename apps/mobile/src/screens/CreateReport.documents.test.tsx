// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const { publishReportMock, publishReportWithPhotosMock, publishReportWithAttachmentsMock, photo, nativeMedia } =
  vi.hoisted(() => ({
    publishReportMock: vi.fn(),
    publishReportWithPhotosMock: vi.fn(),
    publishReportWithAttachmentsMock: vi.fn(),
    photo: {
      isNativeCameraAvailable: vi.fn(() => false),
      normalizeForUpload: vi.fn(async (file: File) => file),
    },
    nativeMedia: {
      chooseNativeImage: vi.fn(),
      chooseNativeImages: vi.fn(),
      importNativeImageUri: vi.fn(),
    },
  }));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" },
  Plugins: { ShortLinkResolver: { resolve: vi.fn() } },
}));
vi.mock("react-router", async () => {
  const { createElement } = await import("react");
  return {
    useNavigate: () => vi.fn(),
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
    publishReportWithAttachments: (...args: unknown[]) => publishReportWithAttachmentsMock(...args),
  };
});
vi.mock("../services/photo", () => photo);
vi.mock("../services/media/nativeMedia", () => ({
  chooseNativeImage: nativeMedia.chooseNativeImage,
  chooseNativeImages: nativeMedia.chooseNativeImages,
  importNativeImageUri: nativeMedia.importNativeImageUri,
  importedImageToFile: (item: { fileName?: string; derivative: { bytes: Uint8Array; mimeType: string } }) =>
    new File([item.derivative.bytes.slice()], item.fileName || "photo.jpg", { type: item.derivative.mimeType }),
}));

import { CreateReport } from "./CreateReport";
import { clearDraft, saveDraft } from "../services/reportDraft";
import { clearPhotoStore } from "../services/photoStore";
import { clearDocumentStore } from "../services/reportDocuments";
import { todayInputValue } from "../utils/dates";
import { chooseCategory } from "../test-utils/reportCategory";

function seedBasics(): void {
  saveDraft({
    type: "LOST",
    title: "",
    description: "a black phone lost near the library entrance",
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

async function fillTitleCategory(title: string): Promise<void> {
  fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: title } });
  await chooseCategory("Electronics");
}

function submit(): void {
  fireEvent.submit(screen.getByRole("button", { name: /publish/i }).closest("form")!);
}

/** The always-present photo input is first; the document input mounts on demand. */
function pickPhoto(file: File): void {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
}

function pickDocuments(...files: File[]): void {
  fireEvent.click(screen.getByRole("button", { name: /add pdf or text/i }));
  const input = screen.getByTestId("report-document-input") as HTMLInputElement;
  fireEvent.change(input, { target: { files } });
}

beforeEach(() => {
  publishReportMock.mockReset();
  publishReportWithPhotosMock.mockReset();
  publishReportWithAttachmentsMock.mockReset();
  publishReportWithAttachmentsMock.mockResolvedValue("p-docs");
  photo.isNativeCameraAvailable.mockReset();
  photo.isNativeCameraAvailable.mockReturnValue(false);
  clearDraft();
  clearPhotoStore();
  clearDocumentStore("u1");
  (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => "blob:preview");
  (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  clearDraft();
  clearPhotoStore();
  clearDocumentStore("u1");
});

describe("CreateReport documents", () => {
  it("a document-only report publishes through the attachment pipeline", async () => {
    seedBasics();
    render(<CreateReport />);
    await fillTitleCategory("Lost passport");
    const pdf = new File(["%PDF-1.7 fake"], "passport.pdf", { type: "application/pdf" });
    pickDocuments(pdf);
    await screen.findByText("passport.pdf");
    submit();

    await waitFor(() =>
      expect(publishReportWithAttachmentsMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Lost passport" }),
        [],
        [pdf],
        expect.objectContaining({ traceId: expect.any(String) }),
      ),
    );
    expect(publishReportMock).not.toHaveBeenCalled();
    expect(publishReportWithPhotosMock).not.toHaveBeenCalled();
  });

  it("a photo and a document publish together in one ordered call", async () => {
    seedBasics();
    render(<CreateReport />);
    await fillTitleCategory("Lost bag");
    const photoFile = new File(["image-bytes"], "bag.jpg", { type: "image/jpeg" });
    pickPhoto(photoFile);
    await screen.findByRole("img", { name: /photo 1 of/i });
    const text = new File(["notes"], "notes.txt", { type: "text/plain" });
    pickDocuments(text);
    await screen.findByText("notes.txt");
    submit();

    await waitFor(() =>
      expect(publishReportWithAttachmentsMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Lost bag" }),
        [photoFile],
        [text],
        expect.objectContaining({ traceId: expect.any(String) }),
      ),
    );
  });

  it("a document is listed as a file, never as a photo in the carousel", async () => {
    seedBasics();
    render(<CreateReport />);
    await fillTitleCategory("Lost keys");
    pickDocuments(new File(["%PDF-1.7"], "keys.pdf", { type: "application/pdf" }));

    const listed = await screen.findByRole("list", { name: /attached documents/i });
    expect(listed.textContent).toContain("keys.pdf");
    expect(screen.queryByRole("img", { name: /photo 1 of/i })).toBeNull();
    expect(screen.queryByRole("img", { name: /keys\.pdf/i })).toBeNull();
  });

  it("names the shared slots when documents use every attachment slot", async () => {
    seedBasics();
    render(<CreateReport />);
    await fillTitleCategory("Lost folder");
    const docs = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"].map(
      (name) => new File(["note"], name, { type: "text/plain" }),
    );
    pickDocuments(...docs);
    await screen.findByText("e.txt");

    // The shared five-attachment budget is spent by documents, so the form
    // must not offer a zero-photo picker beside dead controls.
    expect(screen.getByText(/all attachment slots are used by documents/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /choose up to 0 photos/i })).toBeNull();
    expect(screen.queryByText(/add up to 0 photos/i)).toBeNull();
  });

  it("rejects a file that is not a PDF or plain text", async () => {
    seedBasics();
    render(<CreateReport />);
    await fillTitleCategory("Lost watch");
    pickDocuments(new File(["MZ"], "malware.exe", { type: "application/x-msdownload" }));

    expect(await screen.findByText(/choose a pdf or a plain-text file/i)).toBeTruthy();
    expect(screen.queryByRole("list", { name: /attached documents/i })).toBeNull();
  });

  it("offers report documents on a device with a native camera bridge", async () => {
    photo.isNativeCameraAvailable.mockReturnValue(true);
    seedBasics();
    render(<CreateReport />);
    await fillTitleCategory("Lost tripod");

    const add = await screen.findByRole("button", { name: /add pdf or text/i });
    expect(screen.queryByText(/isn't available on this device/i)).toBeNull();
    fireEvent.click(add);
    expect(screen.getByTestId("report-document-input")).toBeTruthy();

    pickDocuments(new File(["%PDF-1.7"], "tripod.pdf", { type: "application/pdf" }));
    const listed = await screen.findByRole("list", { name: /attached documents/i });
    expect(listed.textContent).toContain("tripod.pdf");
  });
});
