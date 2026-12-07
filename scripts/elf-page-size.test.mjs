import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  PAGE_SIZE_16K,
  abiFor64BitEntry,
  auditNativeEntries,
  nativeLibraryErrors,
  parseElf,
} from "./elf-page-size.mjs";

/** Minimal ELF64 with one program header per entry in `loads`. */
function elf64(machine, loads) {
  const phoff = 64;
  const phentsize = 56;
  const buffer = Buffer.alloc(phoff + phentsize * loads.length);
  buffer.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  buffer.writeUInt16LE(2, 16);
  buffer.writeUInt16LE(machine, 18);
  buffer.writeUInt32LE(1, 20);
  buffer.writeBigUInt64LE(BigInt(phoff), 32);
  buffer.writeUInt16LE(64, 52);
  buffer.writeUInt16LE(phentsize, 54);
  buffer.writeUInt16LE(loads.length, 56);
  loads.forEach((load, index) => {
    const at = phoff + index * phentsize;
    buffer.writeUInt32LE(load.type ?? 1, at);
    buffer.writeBigUInt64LE(BigInt(load.offset ?? 0), at + 8);
    buffer.writeBigUInt64LE(BigInt(load.vaddr ?? 0), at + 16);
    buffer.writeBigUInt64LE(0n, at + 24);
    buffer.writeBigUInt64LE(BigInt(load.filesz ?? 0), at + 32);
    buffer.writeBigUInt64LE(BigInt(load.memsz ?? 0), at + 40);
    buffer.writeBigUInt64LE(BigInt(load.align), at + 48);
  });
  return buffer;
}

/** Minimal ELF32 with the same program-header layout rules. */
function elf32(machine, align) {
  const phoff = 52;
  const buffer = Buffer.alloc(phoff + 32);
  buffer.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1], 0);
  buffer.writeUInt16LE(2, 16);
  buffer.writeUInt16LE(machine, 18);
  buffer.writeUInt32LE(1, 20);
  buffer.writeUInt32LE(phoff, 28);
  buffer.writeUInt16LE(52, 40);
  buffer.writeUInt16LE(32, 42);
  buffer.writeUInt16LE(1, 44);
  buffer.writeUInt32LE(1, phoff);
  buffer.writeUInt32LE(0, phoff + 4);
  buffer.writeUInt32LE(0, phoff + 8);
  buffer.writeUInt32LE(align, phoff + 28);
  return buffer;
}

const ARM64 = "lib/arm64-v8a/libsample.so";
const X86_64 = "lib/x86_64/libsample.so";

test("a 16 KiB-aligned ELF64 library passes for arm64-v8a and x86_64", () => {
  assert.deepEqual(nativeLibraryErrors(ARM64, elf64(183, [{ align: PAGE_SIZE_16K }])), []);
  assert.deepEqual(nativeLibraryErrors(X86_64, elf64(62, [{ align: PAGE_SIZE_16K }])), []);
  // Larger power-of-two alignments (64 KiB, 2 MiB) are what NDK builds emit.
  assert.deepEqual(nativeLibraryErrors(ARM64, elf64(183, [{ align: 65536 }])), []);
  assert.deepEqual(nativeLibraryErrors(ARM64, elf64(183, [{ align: 2097152 }])), []);
});

test("a 4 KiB-aligned LOAD fails and names the alignment", () => {
  const errors = nativeLibraryErrors(ARM64, elf64(183, [{ align: 4096 }]));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /p_align 4096/);
});

test("one bad LOAD among good ones still fails", () => {
  const errors = nativeLibraryErrors(
    ARM64,
    elf64(183, [{ offset: 0, vaddr: 0, align: 16384 }, { offset: 0x4000, vaddr: 0x8000, align: 4096 }]),
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /PT_LOAD 1 p_align 4096/);
});

test("a page-congruent mismatch fails even when p_align is large", () => {
  const errors = nativeLibraryErrors(ARM64, elf64(183, [{ offset: 0, vaddr: 4096, align: 16384 }]));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /p_vaddr 0x1000 does not match p_offset 0x0/);
});

test("a non-power-of-two p_align fails", () => {
  const errors = nativeLibraryErrors(ARM64, elf64(183, [{ align: 24576 }]));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /power of two/);
});

test("ELF identity is enforced: machine, class, entry size and endianness", () => {
  assert.match(nativeLibraryErrors(ARM64, elf64(62, [{ align: 16384 }]))[0], /machine 62, expected 183/);
  const wrongEntrySize = elf32(183, 16384);
  wrongEntrySize.writeUInt16LE(56, 42);
  assert.match(nativeLibraryErrors(ARM64, wrongEntrySize)[0], /program header entry size 56, expected 32/);
  assert.match(nativeLibraryErrors(ARM64, elf32(183, 16384))[0], /ELF class 32 in the arm64-v8a directory/);
  const bigEndian = elf64(183, [{ align: 16384 }]);
  bigEndian[5] = 2;
  assert.match(nativeLibraryErrors(ARM64, bigEndian)[0], /little-endian/);
});

test("malformed files fail closed instead of being skipped", () => {
  assert.match(nativeLibraryErrors(ARM64, Buffer.from("not elf"))[0], /shorter than an ELF/);
  assert.match(nativeLibraryErrors(ARM64, Buffer.alloc(64))[0], /not an ELF file/);
  const truncated = elf64(183, [{ align: 16384 }]).subarray(0, 80);
  assert.match(nativeLibraryErrors(ARM64, truncated)[0], /runs past the end/);
  const noLoads = elf64(183, [{ type: 2, align: 16384 }]);
  assert.match(nativeLibraryErrors(ARM64, noLoads)[0], /no PT_LOAD segments/);
});

test("32-bit and unknown ABI entries are not this gate's concern", () => {
  assert.equal(nativeLibraryErrors("lib/armeabi-v7a/libsample.so", elf32(40, 4096)).length, 0);
  assert.equal(nativeLibraryErrors("lib/x86/libsample.so", elf32(3, 4096)).length, 0);
  assert.equal(nativeLibraryErrors("lib/arm64-v8a/classes.dex", Buffer.alloc(0)).length, 0);
  assert.equal(nativeLibraryErrors("assets/libsample.so", Buffer.alloc(0)).length, 0);
  assert.equal(abiFor64BitEntry(ARM64), "arm64-v8a");
  assert.equal(abiFor64BitEntry("lib/armeabi-v7a/libsample.so"), null);
  // An AAB carries the same library under its module directory.
  assert.equal(abiFor64BitEntry("base/lib/arm64-v8a/libsample.so"), "arm64-v8a");
  assert.equal(abiFor64BitEntry("base/lib/x86_64/libsample.so"), "x86_64");
  assert.equal(abiFor64BitEntry("feature/lib/arm64-v8a/libsample.so"), "arm64-v8a");
  assert.equal(abiFor64BitEntry("base/lib/armeabi-v7a/libsample.so"), null);
  assert.equal(abiFor64BitEntry("base/lib/arm64-v8a/notalibrary.txt"), null);
});

test("auditNativeEntries reports unreadable libraries and keeps the passing list", () => {
  const bytes = elf64(183, [{ align: 16384 }]);
  const files = new Map([
    [ARM64, bytes],
    ["lib/x86_64/libbroken.so", elf64(62, [{ align: 4096 }])],
  ]);
  const result = auditNativeEntries(
    [ARM64, "lib/x86_64/libbroken.so", "lib/x86_64/libunreadable.so", "classes.dex"],
    (entry) => {
      if (!files.has(entry)) throw new Error("unzip: entry not found");
      return files.get(entry);
    },
  );
  assert.deepEqual(result.checked, [ARM64]);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /libbroken\.so: PT_LOAD 0 p_align 4096/);
  assert.match(result.errors[1], /libunreadable\.so: could not be read \(unzip: entry not found\)/);
});

test("parseElf returns program headers without throwing", () => {
  const parsed = parseElf(elf64(183, [{ type: 1, offset: 0, vaddr: 0, align: 16384 }]));
  assert.equal(parsed.bits, 64);
  assert.equal(parsed.machine, 183);
  assert.equal(parsed.segments.length, 1);
  assert.equal(parsed.segments[0].type, 1);
  assert.equal(parsed.segments[0].align, 16384);
});

test("the CLI fails closed on a file that is not a ZIP", () => {
  const directory = mkdtempSync(join(tmpdir(), "norfold-16k-"));
  try {
    const artifact = join(directory, "broken.apk");
    writeFileSync(artifact, "this is not a zip archive");
    const cli = resolve(import.meta.dirname, "check-16k-alignment.mjs");
    assert.throws(
      () => execFileSync(process.execPath, [cli, "--artifact", artifact], { stdio: "pipe" }),
      (error) => error.status === 1 && /cannot list ZIP entries/.test(String(error.stderr)),
    );
    assert.throws(
      () => execFileSync(process.execPath, [cli], { stdio: "pipe" }),
      (error) => error.status === 2 && /refuses to pass unexamined/.test(String(error.stderr)),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
