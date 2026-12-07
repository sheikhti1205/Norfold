/**
 * 16 KiB page-size compatibility for packaged 64-bit native libraries.
 *
 * Play rejects an app on 16 KiB-page devices when a shipped .so was linked with
 * 4 KiB ELF alignment. Nothing about a successful Gradle build, a valid APK
 * signature, or a passing zipalign proves that, so this module parses the ELF
 * program headers of every `lib/<abi>/*.so` entry itself.
 *
 * Rules for a 64-bit ABI (arm64-v8a, x86_64):
 *   - the file must be a little-endian ELF64 built for that ABI's machine;
 *   - every PT_LOAD segment must have a 16 KiB-or-larger power-of-two p_align;
 *   - every PT_LOAD must satisfy p_vaddr == p_offset (mod 16 KiB).
 *
 * 32-bit ABIs are ignored: the Play requirement applies to 64-bit devices, and
 * armeabi-v7a libraries are linked with 4 KiB pages by design.
 */

export const PAGE_SIZE_16K = 16384;

/** ABI directory -> ELF e_machine value for the ABIs Play checks. */
export const NATIVE_ABIS_64 = Object.freeze({
  "arm64-v8a": 183, // EM_AARCH64
  x86_64: 62, // EM_X86_64
});

const PT_LOAD = 1;
const ELFCLASS32 = 1;
const ELFCLASS64 = 2;
const ELFDATA2LSB = 1;

/**
 * The 64-bit ABI a package entry belongs to, or null when the entry is not a
 * 64-bit shared library this gate covers.
 */
export function abiFor64BitEntry(entry) {
  // An APK stores libraries at `lib/<abi>/<name>.so`; an AAB prefixes them with
  // the module (`base/lib/<abi>/<name>.so`), so any leading module segments are
  // allowed and the `lib/<abi>/<name>.so` tail is what identifies the ABI.
  const match = /^(?:[A-Za-z0-9._-]+\/)*lib\/([^/]+)\/[^/]+\.so$/i.exec(entry);
  if (!match) return null;
  return Object.hasOwn(NATIVE_ABIS_64, match[1]) ? match[1] : null;
}

/**
 * Parse the ELF identification and program header table. Returns
 * `{ bits, machine, segments }` or `{ error }` — never throws on malformed
 * input, so a corrupt library is reported instead of crashing the gate.
 */
export function parseElf(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (bytes.length < 16) return { error: "shorter than an ELF identification header" };
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) {
    return { error: "not an ELF file" };
  }
  const bits = bytes[4] === ELFCLASS64 ? 64 : bytes[4] === ELFCLASS32 ? 32 : 0;
  if (!bits) return { error: `unsupported ELF class ${bytes[4]}` };
  if (bytes[5] !== ELFDATA2LSB) return { error: "not a little-endian ELF file" };

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const machine = view.getUint16(18, true);
  const phoff = bits === 64 ? Number(view.getBigUint64(32, true)) : view.getUint32(28, true);
  const phentsize = view.getUint16(bits === 64 ? 54 : 42, true);
  const phnum = view.getUint16(bits === 64 ? 56 : 44, true);
  const expectedEntrySize = bits === 64 ? 56 : 32;

  if (phnum === 0) return { error: "no program header table" };
  // PN_XNUM stores the real count in section header 0; no Android library needs
  // it, and guessing would hide a malformed file.
  if (phnum === 0xffff) return { error: "extended program header numbering is not supported" };
  if (phentsize !== expectedEntrySize) {
    return { error: `program header entry size ${phentsize}, expected ${expectedEntrySize}` };
  }
  if (!Number.isSafeInteger(phoff) || phoff < 16 || phoff + phnum * phentsize > bytes.length) {
    return { error: "program header table runs past the end of the file" };
  }

  const segments = [];
  for (let index = 0; index < phnum; index += 1) {
    const at = phoff + index * phentsize;
    if (bits === 64) {
      segments.push({
        type: view.getUint32(at, true),
        offset: Number(view.getBigUint64(at + 8, true)),
        vaddr: Number(view.getBigUint64(at + 16, true)),
        memsz: Number(view.getBigUint64(at + 40, true)),
        align: Number(view.getBigUint64(at + 48, true)),
      });
    } else {
      segments.push({
        type: view.getUint32(at, true),
        offset: view.getUint32(at + 4, true),
        vaddr: view.getUint32(at + 8, true),
        memsz: view.getUint32(at + 20, true),
        align: view.getUint32(at + 28, true),
      });
    }
  }
  return { bits, machine, segments };
}

/** True when every PT_LOAD of a parsed library satisfies the 16 KiB rules. */
export function loadAlignmentOf(segment) {
  return segment.type === PT_LOAD ? segment.align : null;
}

/**
 * Every 16 KiB problem with one packaged library. An entry outside a 64-bit ABI
 * directory is not this gate's concern and yields no errors.
 */
export function nativeLibraryErrors(entry, buffer) {
  const abi = abiFor64BitEntry(entry);
  if (!abi) return [];

  const parsed = parseElf(buffer);
  if (parsed.error) return [`${entry}: ${parsed.error}`];

  const errors = [];
  const expectedMachine = NATIVE_ABIS_64[abi];
  if (parsed.bits !== 64) errors.push(`${entry}: ELF class ${parsed.bits} in the ${abi} directory`);
  if (parsed.machine !== expectedMachine) {
    errors.push(`${entry}: ELF machine ${parsed.machine}, expected ${expectedMachine} for ${abi}`);
  }

  const loads = parsed.segments.filter((segment) => segment.type === PT_LOAD);
  if (loads.length === 0) errors.push(`${entry}: no PT_LOAD segments`);
  loads.forEach((segment, index) => {
    const powerOfTwo = segment.align > 0 && (segment.align & (segment.align - 1)) === 0;
    if (!powerOfTwo || segment.align < PAGE_SIZE_16K) {
      errors.push(
        `${entry}: PT_LOAD ${index} p_align ${segment.align} is not a 16 KiB-or-larger power of two`,
      );
    }
    if ((segment.vaddr - segment.offset) % PAGE_SIZE_16K !== 0) {
      errors.push(
        `${entry}: PT_LOAD ${index} p_vaddr 0x${segment.vaddr.toString(16)} does not match p_offset 0x${segment.offset.toString(16)} modulo 16 KiB`,
      );
    }
  });
  return errors;
}

/**
 * Audit a container's entry listing. `readEntry(entry)` returns the entry's
 * bytes and may throw; an unreadable library fails the gate rather than being
 * skipped. Returns `{ checked, errors }`, where `checked` lists the libraries
 * that passed.
 */
export function auditNativeEntries(entries, readEntry) {
  const checked = [];
  const errors = [];
  for (const entry of entries) {
    if (!abiFor64BitEntry(entry)) continue;
    let bytes;
    try {
      bytes = readEntry(entry);
    } catch (error) {
      errors.push(`${entry}: could not be read (${error instanceof Error ? error.message : error})`);
      continue;
    }
    const libraryErrors = nativeLibraryErrors(entry, bytes);
    if (libraryErrors.length) errors.push(...libraryErrors);
    else checked.push(entry);
  }
  return { checked, errors };
}
