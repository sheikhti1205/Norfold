import { Capacitor, registerPlugin } from "@capacitor/core";

/**
 * Delivery of a generated PDF.
 *
 * Android writes through the existing `NorfoldFileExport` bridge, which
 * publishes into public Downloads with the same name/MIME/size policy a chat
 * export uses; the PDF never leaves the device. The web build downloads it
 * with a typed Blob. Both paths hand back the final file name, so the caller
 * can say where the file went instead of guessing.
 */

export type PdfSaveOutcome =
  | { readonly status: "saved"; readonly name: string }
  | { readonly status: "downloaded"; readonly name: string };

interface FileExportBridge {
  saveDocument(input: {
    name: string;
    mime: string;
    base64: string;
  }): Promise<{ saved?: boolean; name?: string }>;
}

const nativeExport = registerPlugin<FileExportBridge>("NorfoldFileExport");

/** Base64 for a bounded byte array, without spreading the whole buffer. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    const end = Math.min(index + chunk, bytes.length);
    for (let offset = index; offset < end; offset += 1) {
      binary += String.fromCharCode(bytes[offset] ?? 0);
    }
  }
  return btoa(binary);
}

async function saveNative(bytes: Uint8Array, fileName: string): Promise<PdfSaveOutcome> {
  const result = await nativeExport.saveDocument({
    name: fileName,
    mime: "application/pdf",
    base64: toBase64(bytes),
  });
  if (!result?.saved) throw new Error("The PDF could not be saved.");
  return { status: "saved", name: result.name && result.name.length > 0 ? result.name : fileName };
}

function downloadInBrowser(bytes: Uint8Array, fileName: string): PdfSaveOutcome {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new Error("Saving a PDF is not supported in this browser.");
  }
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const blob = new Blob([buffer], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // The browser reads the object URL after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return { status: "downloaded", name: fileName };
}

export async function saveInsightsPdf(bytes: Uint8Array, fileName: string): Promise<PdfSaveOutcome> {
  if (Capacitor.isNativePlatform()) return saveNative(bytes, fileName);
  return downloadInBrowser(bytes, fileName);
}
