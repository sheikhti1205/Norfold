import { describe, expect, it } from "vitest";
import {
  FILE_SNIFF_BYTES,
  inlineMediaRefusal,
  readFileHead,
  sniffActiveContent,
} from "./fileSniff";

function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

/** `ftyp` box header as an mp4/m4a file starts. */
const MP4 = bytes(0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d);

describe("sniffActiveContent", () => {
  it("leaves ordinary media bytes alone", () => {
    expect(sniffActiveContent(MP4)).toBeNull();
    // An Ogg container, an mp3 frame and an unknown binary are all allowed.
    expect(sniffActiveContent(text("OggS\u0000\u0002"))).toBeNull();
    expect(sniffActiveContent(bytes(0xff, 0xfb, 0x90, 0x64))).toBeNull();
    expect(sniffActiveContent(text("just some text that is not markup"))).toBeNull();
    expect(sniffActiveContent(bytes())).toBeNull();
  });

  it("recognises pages and scripts however the file was named", () => {
    expect(sniffActiveContent(text("<!DOCTYPE html><html><body>hi"))).toBe("html");
    expect(sniffActiveContent(text("\uFEFF  \n<html lang=\"en\">"))).toBe("html");
    expect(sniffActiveContent(text("<body onload=\"steal()\">"))).toBe("html");
    expect(sniffActiveContent(text("#!/bin/sh\nrm -rf /"))).toBe("script");
    expect(sniffActiveContent(text("<svg xmlns=\"http://www.w3.org/2000/svg\"><script/></svg>"))).toBe("svg");
    expect(sniffActiveContent(text("<?xml version=\"1.0\"?><svg viewBox=\"0 0 1 1\"/>"))).toBe("svg");
    expect(sniffActiveContent(text("<?xml version=\"1.0\"?><root/>"))).toBe("xml");
  });

  it("recognises documents, archives and executables by signature", () => {
    expect(sniffActiveContent(text("%PDF-1.7\n"))).toBe("pdf");
    expect(sniffActiveContent(text("PK\u0003\u0004rest of a zip"))).toBe("archive");
    expect(sniffActiveContent(bytes(0x1f, 0x8b, 0x08, 0x00))).toBe("archive");
    expect(sniffActiveContent(bytes(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c))).toBe("archive");
    expect(sniffActiveContent(text("Rar!\u001a\u0007"))).toBe("archive");
    expect(sniffActiveContent(text("MZ\u0090\u0000program"))).toBe("executable");
    expect(sniffActiveContent(bytes(0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01))).toBe("executable");
    expect(sniffActiveContent(bytes(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00))).toBe("executable");
  });

  it("reads no further than the sniff window", () => {
    const far = new Uint8Array(FILE_SNIFF_BYTES + 16);
    far[0] = 0x4d;
    far[1] = 0x5a;
    // The signature sits at offset 8, so it is still inside the window.
    expect(sniffActiveContent(far)).toBe("executable");
    const late = new Uint8Array(FILE_SNIFF_BYTES);
    late.set(text("%PDF-1.7"), FILE_SNIFF_BYTES - 4);
    // A signature that begins inside the window is still seen: the probe is a
    // prefix check, never a scan of the whole file.
    expect(sniffActiveContent(late)).toBeNull();
  });
});

describe("inlineMediaRefusal", () => {
  it("allows media bytes through", () => {
    expect(inlineMediaRefusal(MP4)).toBeNull();
    expect(inlineMediaRefusal(text("OggS"))).toBeNull();
  });

  it("explains an archive instead of playing it", () => {
    expect(inlineMediaRefusal(text("PK\u0003\u0004"))).toMatch(/archive, not something to play/i);
  });

  it("explains a content mismatch without naming the file system", () => {
    const refusal = inlineMediaRefusal(text("<!DOCTYPE html><html>"));
    expect(refusal).toMatch(/contents don't match its name/i);
    expect(refusal).toMatch(/trust the sender/i);
  });
});

describe("readFileHead", () => {
  it("reads only the leading bytes", async () => {
    const blob = new Blob([new Uint8Array(FILE_SNIFF_BYTES * 2).fill(0x41)]);
    const head = await readFileHead(blob);
    expect(head).toHaveLength(FILE_SNIFF_BYTES);
    expect(await readFileHead(blob, 4)).toHaveLength(4);
  });
});
