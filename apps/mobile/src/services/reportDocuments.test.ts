// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { resolveMock, nativeState, registerPluginMock } = vi.hoisted(() => ({
  resolveMock: vi.fn(),
  nativeState: { native: false, platform: "web" },
  registerPluginMock: vi.fn(),
}));

vi.mock("./media/privateMedia", () => ({ resolveMediaUrl: resolveMock }));
vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => nativeState.native,
    getPlatform: () => nativeState.platform,
    isPluginAvailable: () => true,
  },
  registerPlugin: (...args: unknown[]) => registerPluginMock(...args),
}));

import {
  MAX_REPORT_ATTACHMENTS,
  REPORT_DOCUMENT_MAX_BYTES,
  clearDocumentStore,
  downloadReportDocument,
  dropStashedDocument,
  formatReportDocumentSize,
  getStashedDocument,
  isReportDocumentAttachment,
  openReportDocument,
  reportDocumentDisplayName,
  reportDocumentExtension,
  reportDocumentFormat,
  reportDocumentKindLabel,
  reportDocumentRejection,
  reportDocumentUserMessage,
  stashDocumentFile,
} from "./reportDocuments";
import { ApiError } from "./session";

function fakeFile(name: string, type: string, size: number): File {
  return { name, type, size } as unknown as File;
}

const pdfBytes = new TextEncoder().encode("%PDF-1.7\n%fake\n%%EOF").buffer;
const textBytes = new TextEncoder().encode("plain notes").buffer;

function fetchOf(bytes: ArrayBufferLike) {
  return vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => bytes }));
}

interface FakePopup {
  opener: unknown;
  location: { href: string };
  close: ReturnType<typeof vi.fn>;
}

let popup: FakePopup;
let clickSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resolveMock.mockReset();
  registerPluginMock.mockReset();
  nativeState.native = false;
  nativeState.platform = "web";
  popup = { opener: {}, location: { href: "" }, close: vi.fn() };
  vi.stubGlobal("open", vi.fn(() => popup));
  (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => "blob:document");
  (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
  clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("report document policy", () => {
  it("accepts only PDF and plain text within the 8 MiB ceiling", () => {
    expect(reportDocumentRejection(fakeFile("a.pdf", "application/pdf", 10))).toBeNull();
    expect(reportDocumentRejection(fakeFile("a.txt", "text/plain", 10))).toBeNull();
    expect(reportDocumentRejection(fakeFile("a.exe", "application/x-msdownload", 10))).toMatch(
      /pdf or a plain-text file/i,
    );
    expect(reportDocumentRejection(fakeFile("empty.pdf", "application/pdf", 0))).toMatch(/empty/i);
    expect(
      reportDocumentRejection(fakeFile("big.pdf", "application/pdf", REPORT_DOCUMENT_MAX_BYTES + 1)),
    ).toMatch(/8 MB/i);
  });

  it("derives the same format/extension the staging RPC does", () => {
    expect(reportDocumentFormat("application/pdf")).toBe("pdf");
    expect(reportDocumentFormat("text/plain")).toBe("text");
    expect(reportDocumentFormat("image/jpeg")).toBeNull();
    expect(reportDocumentExtension("application/pdf")).toBe("pdf");
    expect(reportDocumentExtension("text/plain")).toBe("txt");
    expect(reportDocumentExtension("image/png")).toBeNull();
    expect(reportDocumentKindLabel("application/pdf")).toBe("PDF");
    expect(reportDocumentKindLabel("text/plain")).toBe("Text");
    expect(reportDocumentKindLabel("image/png")).toBe("File");
  });

  it("recognises documents but never images", () => {
    expect(isReportDocumentAttachment({ mimeType: "application/pdf" })).toBe(true);
    expect(isReportDocumentAttachment({ mimeType: "text/plain" })).toBe(true);
    expect(isReportDocumentAttachment({ mimeType: "image/jpeg" })).toBe(false);
    expect(MAX_REPORT_ATTACHMENTS).toBe(5);
  });

  it("shows a bounded display name and size", () => {
    expect(reportDocumentDisplayName(fakeFile("C:\\Users\\a\\evidence.pdf", "application/pdf", 1))).toBe(
      "evidence.pdf",
    );
    expect(reportDocumentDisplayName(fakeFile("", "text/plain", 1))).toBe("Document");
    expect(formatReportDocumentSize(0)).toBe("0 KB");
    expect(formatReportDocumentSize(512)).toBe("512 B");
    expect(formatReportDocumentSize(2048)).toBe("2 KB");
    expect(formatReportDocumentSize(1024 * 1024 * 1.5)).toBe("1.5 MB");
  });
});

describe("report document session store", () => {
  it("stashes, reads and drops a document for one account only", () => {
    const file = fakeFile("evidence.pdf", "application/pdf", 12);
    const stashed = stashDocumentFile(file, "u1");
    expect(stashed.name).toBe("evidence.pdf");
    expect(stashed.mime).toBe("application/pdf");
    expect(stashed.size).toBe(12);
    expect(getStashedDocument("u1", stashed.id)).toBe(stashed);
    expect(getStashedDocument("u2", stashed.id)).toBeNull();
    dropStashedDocument("u1", stashed.id);
    expect(getStashedDocument("u1", stashed.id)).toBeNull();
  });

  it("clears one account's live documents", () => {
    const stashed = stashDocumentFile(fakeFile("a.txt", "text/plain", 3), "u1");
    clearDocumentStore("u1");
    expect(getStashedDocument("u1", stashed.id)).toBeNull();
  });
});

describe("openReportDocument (web)", () => {
  it("denies an unresolvable document and closes the reserved tab", async () => {
    resolveMock.mockResolvedValue(undefined);
    await expect(
      openReportDocument({ fileUrl: "u/doc.pdf", mimeType: "application/pdf", fileName: "doc.pdf", fileSize: 1024 }),
    ).rejects.toThrow(/access to this document/i);
    expect(popup.close).toHaveBeenCalled();
  });

  it("reports a blocked viewer tab instead of pretending to open", async () => {
    vi.stubGlobal("open", vi.fn(() => null));
    resolveMock.mockResolvedValue("https://signed.test/doc.pdf");
    await expect(
      openReportDocument({ fileUrl: "u/doc.pdf", mimeType: "application/pdf", fileName: "doc.pdf", fileSize: 1024 }),
    ).rejects.toThrow(/blocked the viewer tab/i);
  });

  it("opens a verified PDF from a typed blob, severing the opener", async () => {
    resolveMock.mockResolvedValue("https://signed.test/doc.pdf");
    vi.stubGlobal("fetch", fetchOf(pdfBytes));

    await openReportDocument({
      fileUrl: "u/doc.pdf",
      mimeType: "application/pdf",
      fileName: "doc.pdf",
      fileSize: pdfBytes.byteLength,
    });

    expect(popup.opener).toBeNull();
    expect(popup.location.href).toBe("blob:document");
    const blob = (URL.createObjectURL as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Blob;
    expect(blob.type).toBe("application/pdf");
  });

  it("refuses bytes that are not a real PDF", async () => {
    resolveMock.mockResolvedValue("https://signed.test/doc.pdf");
    vi.stubGlobal("fetch", fetchOf(new TextEncoder().encode("not a pdf").buffer));

    await expect(
      openReportDocument({ fileUrl: "u/doc.pdf", mimeType: "application/pdf", fileName: "doc.pdf", fileSize: 1024 }),
    ).rejects.toThrow(/can't be opened/i);
    expect(popup.close).toHaveBeenCalled();
  });

  it("forces plain text to a non-executable text type", async () => {
    resolveMock.mockResolvedValue("https://signed.test/doc.txt");
    vi.stubGlobal("fetch", fetchOf(textBytes));

    await openReportDocument({
      fileUrl: "u/doc.txt",
      mimeType: "text/plain",
      fileName: "doc.txt",
      fileSize: textBytes.byteLength,
    });

    const blob = (URL.createObjectURL as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Blob;
    expect(blob.type).toBe("text/plain;charset=utf-8");
  });

  it("says so on a native platform with no export bridge path", async () => {
    nativeState.native = true;
    nativeState.platform = "ios";
    resolveMock.mockResolvedValue("https://signed.test/doc.pdf");

    await expect(
      openReportDocument({ fileUrl: "u/doc.pdf", mimeType: "application/pdf", fileName: "doc.pdf", fileSize: 1024 }),
    ).rejects.toThrow(/isn't available on this platform/i);
  });
});

describe("downloadReportDocument (web)", () => {
  it("downloads a verified PDF through a typed blob anchor", async () => {
    resolveMock.mockResolvedValue("https://signed.test/doc.pdf");
    vi.stubGlobal("fetch", fetchOf(pdfBytes));

    await downloadReportDocument({
      fileUrl: "u/doc.pdf",
      mimeType: "application/pdf",
      fileName: "doc.pdf",
      fileSize: pdfBytes.byteLength,
    });

    expect(clickSpy).toHaveBeenCalled();
    const blob = (URL.createObjectURL as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Blob;
    expect(blob.type).toBe("application/pdf");
  });
});

describe("reportDocumentUserMessage", () => {
  it("keeps the bounded open/download copy verbatim", () => {
    expect(reportDocumentUserMessage(new ApiError("You don't have access to this document.", 403))).toBe(
      "You don't have access to this document.",
    );
  });

  it("falls back to the shared taxonomy for an unexpected throw", () => {
    expect(reportDocumentUserMessage(new Error("boom"))).toBe("Something went wrong. Try again.");
  });
});
