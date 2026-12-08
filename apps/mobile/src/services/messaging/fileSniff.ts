/**
 * Content sniffing for conversation files.
 *
 * The message marker's MIME and the sender's file name both come from the
 * sender, so neither can be trusted on its own. Nothing in the transcript
 * renders file bytes as a page: documents go to the platform export service,
 * images must sniff as an allowlisted raster before a preview is mounted, and
 * video/audio are handed to a media element. This module adds the missing
 * check for that last lane: bytes that are clearly a document, an archive or
 * an executable are never handed over as playable media, however the file was
 * named.
 *
 * It only refuses on positive evidence. Bytes this build does not recognise
 * are allowed through, because a valid container it cannot name must not
 * become a false "your file is broken" refusal.
 */

/** How many leading bytes one inline check reads. */
export const FILE_SNIFF_BYTES = 1024;

export type ActiveContentKind = "html" | "svg" | "xml" | "pdf" | "archive" | "executable" | "script";

function startsWith(head: Uint8Array, bytes: readonly number[]): boolean {
  if (head.length < bytes.length) return false;
  for (let index = 0; index < bytes.length; index += 1) {
    if (head[index] !== bytes[index]) return false;
  }
  return true;
}

function ascii(head: Uint8Array, start: number, length: number): string {
  const end = Math.min(head.length, start + length);
  let text = "";
  for (let index = start; index < end; index += 1) text += String.fromCharCode(head[index]!);
  return text;
}

/**
 * The first recognisable dangerous-or-document format in these bytes, or null
 * when nothing matches. Order matters: binary magic is checked before text so
 * a printable prefix cannot disguise an archive or an executable.
 */
export function sniffActiveContent(head: Uint8Array): ActiveContentKind | null {
  // Documents and containers with a fixed signature.
  if (startsWith(head, [0x25, 0x50, 0x44, 0x46])) return "pdf"; // %PDF-
  if (
    startsWith(head, [0x50, 0x4b, 0x03, 0x04]) // PK.. (zip, docx, apk...)
    || startsWith(head, [0x50, 0x4b, 0x05, 0x06]) // empty zip
    || startsWith(head, [0x50, 0x4b, 0x07, 0x08]) // spanned zip
    || startsWith(head, [0x1f, 0x8b]) // gzip
    || startsWith(head, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) // 7z
    || startsWith(head, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]) // rar
  ) {
    return "archive";
  }
  // Executables and scripts with a binary signature.
  if (
    startsWith(head, [0x4d, 0x5a]) // MZ (DOS/PE)
    || startsWith(head, [0x7f, 0x45, 0x4c, 0x46]) // ELF
    || startsWith(head, [0xfe, 0xed, 0xfa, 0xce]) // Mach-O 64 big endian
    || startsWith(head, [0xcf, 0xfa, 0xed, 0xfe]) // Mach-O 64 little endian
    || startsWith(head, [0xca, 0xfe, 0xba, 0xbe]) // Mach-O fat / Java class
    || startsWith(head, [0x00, 0x61, 0x73, 0x6d]) // wasm
  ) {
    return "executable";
  }

  // Text formats: skip a UTF-8 BOM and leading whitespace, then read a short
  // lower-cased probe. A long XML prolog may precede an SVG root.
  let start = 0;
  if (startsWith(head, [0xef, 0xbb, 0xbf])) start = 3;
  while (
    start < head.length
    && (head[start] === 0x20 || head[start] === 0x09 || head[start] === 0x0a || head[start] === 0x0d)
  ) {
    start += 1;
  }
  const probe = ascii(head, start, 256).toLowerCase();
  if (probe.startsWith("<?xml")) {
    return ascii(head, start, FILE_SNIFF_BYTES).toLowerCase().includes("<svg") ? "svg" : "xml";
  }
  if (probe.startsWith("<svg")) return "svg";
  if (
    probe.startsWith("<!doctype html")
    || probe.startsWith("<html")
    || probe.startsWith("<head")
    || probe.startsWith("<body")
  ) {
    return "html";
  }
  if (probe.startsWith("#!")) return "script";
  return null;
}

/**
 * The refusal a transcript row shows before it refuses to play these bytes as
 * video or audio, or null when the bytes carry no positive evidence of being
 * something else.
 */
export function inlineMediaRefusal(head: Uint8Array): string | null {
  const kind = sniffActiveContent(head);
  if (kind === null) return null;
  if (kind === "archive") {
    return "This is an archive, not something to play. Download it only if you trust the sender.";
  }
  return "This file's contents don't match its name. Download it only if you trust the sender.";
}

/** Read only the leading bytes of a downloaded file, for a sniff. */
export async function readFileHead(blob: Blob, bytes: number = FILE_SNIFF_BYTES): Promise<Uint8Array> {
  const head = blob.slice(0, bytes);
  return new Uint8Array(await head.arrayBuffer());
}
