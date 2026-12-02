import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { checkNativeRetirement } from "./check-native-retirement.mjs";

const root = resolve(import.meta.dirname, "..");
const read = (p) => readFileSync(resolve(root, p), "utf8");
const native = "apps/mobile/android/app/src/main/";

test("retained native live source/build checker passes", () => {
  assert.deepEqual(checkNativeRetirement(root), []);
});

test("app native source has no rejected engines, but keeps embeddings and diagnostics", () => {
  for (const file of ["ai/QwenTextPlugin.kt", "vlm/SmolVlmPlugin.kt", "llama/NorfoldLlama.kt", "vlm/RuntimeTimingRunner.kt", "vlm/DeviceProbe.kt", "vlm/NativeProbe.kt"]) {
    assert.equal(existsSync(resolve(root, native, "java/com/norfold/app", file)), false, file);
  }
  for (const file of ["EmbeddingPlugin.kt", "UniversalSentenceEmbedder.kt", "Diag.kt"]) {
    assert.ok(existsSync(resolve(root, native, "java/com/norfold/app/vlm", file)), file);
  }
  assert.match(read(native + "java/com/norfold/app/download/ModelDownloadPlugin.kt"), /fun supportedAbis\([\s\S]*?Build\.SUPPORTED_ABIS/);
});

test("native build removes rejected acquisition/dependencies without removing Needle or USE", () => {
  const gradle = read("apps/mobile/android/app/build.gradle");
  const cmake = read(native + "cpp/CMakeLists.txt");
  assert.doesNotMatch(gradle, /fetchLlamaCpp|fetch-llama-cpp|litertlm-android|implementation[^\n]*kotlinx-coroutines-android/);
  assert.doesNotMatch(cmake, /findback_llama|third_party\/llama\.cpp|findback_probe/);
  assert.match(gradle, /fetchNeedleEngine/);
  assert.match(gradle, /fetchUseModel/);
  assert.match(gradle, /com\.google\.mediapipe:tasks-text/);
  assert.match(cmake, /add_library\(norfold_needle SHARED needle\/needle_bridge\.cpp\)/);
  assert.match(cmake, /target_link_libraries\(norfold_needle needle/);
});

test("strict package scanner rejects retired payloads instead of requiring LiteRT-LM", () => {
  const scanner = read("scripts/scan-apk.mjs");
  assert.doesNotMatch(scanner, /missingVision|visionAbis|vision JNI missing/);
  assert.match(scanner, /validateNativePackage/);
  assert.match(scanner, /SECRETS/);
  assert.match(scanner, /zipalign/);
});

/* ---------------------------------------------------------------------------
 * Behavioural scanner regression.
 *
 * The string checks above cannot tell a working ownership scan from one that
 * silently stopped reading shaded DEX. These cases run the real `scan-apk.mjs`
 * against a synthetic stored ZIP, so reverting the traversal to canonical-root
 * `classes*.dex` fails here instead of passing quietly.
 * ------------------------------------------------------------------------- */

const CRC_TABLE = new Uint32Array(256).map((_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

/** Minimal STORED zip: enough for `unzip -Z1` / `unzip -p`, no dependency. */
function storedZip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, contents] of files) {
    const data = Buffer.from(contents);
    const nameBytes = Buffer.from(name);
    const crc = crc32(data);

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(0x21, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);

    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt32LE(crc, 16);
    directory.writeUInt32LE(data.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(nameBytes.length, 28);
    directory.writeUInt32LE(offset, 42);

    local.push(header, nameBytes, data);
    central.push(directory, nameBytes);
    offset += header.length + nameBytes.length + data.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function scanSyntheticApk(files) {
  const directory = mkdtempSync(join(tmpdir(), "norfold-scan-apk-"));
  try {
    const apk = join(directory, "synthetic.apk");
    writeFileSync(apk, storedZip(files));
    try {
      const stdout = execFileSync(process.execPath, [resolve(root, "scripts/scan-apk.mjs"), apk], {
        cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
      return { status: 0, output: stdout };
    } catch (error) {
      return { status: error.status ?? 1, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the real scanner rejects retired owners in shaded DEX, not only classes*.dex", () => {
  const payloads = [
    ["assets/legacy/runtime.dex", "Lcom/norfold/app/vlm/LiteRtBackend;"],
    ["res/raw/runtime.dex", "Lcom/google/ai/edge/litertlm/Engine;"],
    ["CLASSES2.DEX", "Lcom/norfold/app/llama/LlamaBridge;"],
    ["lib/arm64-v8a/payload.dex", "Lcom/norfold/app/vlm/SmolVlmPlugin;"],
    ["assets/legacy/runtime.dex", "Lcom/norfold/app/vlm/GpuProbePassRecord;"],
    ["assets/legacy/runtime.dex", "Lcom/norfold/app/vlm/VisionLanguageSplit;"],
    ["assets/legacy/runtime.dex", "Lcom/norfold/app/vlm/LiteRtBackendKt;"],
  ];
  for (const [entry, descriptor] of payloads) {
    const result = scanSyntheticApk([[entry, `dex\n035\0${descriptor}`]]);
    assert.notEqual(result.status, 0, `${entry} should fail the scan`);
    assert.match(result.output, /retired runtime class ownership/, `${entry} ${descriptor}`);
  }
});

test("the same scanner path does not flag a DEX with no retired owner", () => {
  const result = scanSyntheticApk([["assets/legacy/runtime.dex", "dex\n035\0Lcom/norfold/app/vlm/EmbeddingPlugin;"]]);
  assert.doesNotMatch(result.output, /retired runtime class ownership/);
});

/* ---------------------------------------------------------------------------
 * Immersive main window.
 *
 * Source contract only: CI can prove the calls are present and scoped. Only a
 * device can prove the bars disappear, an edge swipe reveals them transiently,
 * and the keyboard still opens with the editor scrolling.
 * ------------------------------------------------------------------------- */

const mainActivity = () => read(native + "java/com/norfold/app/MainActivity.java");

test("MainActivity draws edge to edge and hides both system bars transiently", () => {
  const flat = mainActivity().replace(/\s+/g, " ");
  assert.match(flat, /WindowCompat\.setDecorFitsSystemWindows\(\s*window,\s*false\s*\)/);
  assert.match(flat, /\.hide\(\s*WindowInsetsCompat\.Type\.systemBars\(\)\s*\)/);
  assert.match(
    flat,
    /setSystemBarsBehavior\(\s*WindowInsetsControllerCompat\.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE\s*\)/,
  );
});

test("immersive mode is re-applied after focus and IME changes, scoped to MainActivity", () => {
  const source = mainActivity();
  const flat = source.replace(/\s+/g, " ");
  // One method applies the stored window mode and the bar-icon appearance. A
  // dialog or the closing keyboard can restore the bars, so both edges re-apply
  // it instead of hiding once and hoping.
  assert.match(source, /public void onWindowFocusChanged\(boolean hasFocus\)/);
  assert.match(flat, /if \(hasFocus\) applySystemBars\(\);/);
  assert.match(flat, /isVisible\(WindowInsetsCompat\.Type\.ime\(\)\)/);
  assert.match(flat, /if \(lastImeVisible && !visible\) applySystemBars\(\);/);
  // The re-apply reaches the one owner, which reads the stored choice.
  assert.match(flat, /private void applySystemBars\(\)/);
  assert.match(flat, /NorfoldSystemBarsPlugin\.readImmersive\(this\)/);
  // Turning immersive off restores the bars instead of doing nothing.
  assert.match(flat, /else \{ WindowCompat\.setDecorFitsSystemWindows\(window, true\);/);
  assert.match(flat, /controller\.show\(WindowInsetsCompat\.Type\.systemBars\(\)\)/);
  // The retired per-mode method has no remaining definition or caller.
  assert.doesNotMatch(flat, /applyImmersiveMode/);
  // The listener is removed with the activity, like ImeInsetsPlugin's.
  assert.match(source, /removeOnGlobalLayoutListener\(immersiveReapply\)/);
  // BridgeActivity widens onDestroy to public; a narrower override fails javac.
  assert.match(source, /public void onDestroy\(\)/);
  // A separate activity keeps its own window policy.
  const map = read(native + "java/com/norfold/app/map/NorfoldMapActivity.kt");
  assert.doesNotMatch(map, /BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE/);
  assert.doesNotMatch(map, /\.hide\(\s*WindowInsetsCompat\.Type\.systemBars\(\)\s*\)/);
});

/* ---------------------------------------------------------------------------
 * No platform ActionBar.
 *
 * e552d7d5 set only the AppCompat (unprefixed) attributes, so the framework
 * decor still inflated android:id/action_bar_container from the platform
 * windowActionBar default. The activity window keeps AppTheme.NoActionBarLaunch
 * for its whole life (nothing calls installSplashScreen()), so every app theme
 * must disable the ActionBar in both namespaces.
 * ------------------------------------------------------------------------- */

const ACTION_BAR_THEMES = ["AppTheme", "AppTheme.NoActionBar", "AppTheme.NoActionBarLaunch"];

function styleBlock(source, name) {
  const pattern = new RegExp(`<style\\s+name="${name}"[^>]*>([\\s\\S]*?)</style>`);
  const match = source.match(pattern);
  assert.ok(match, `styles.xml must define <style name="${name}">`);
  return match[1];
}

test("every app theme disables windowActionBar/windowNoTitle in both the support and platform namespaces", () => {
  const styles = read(native + "res/values/styles.xml");
  for (const name of ACTION_BAR_THEMES) {
    const block = styleBlock(styles, name);
    // The support attributes are what AppCompat reads.
    assert.match(block, /<item\s+name="windowActionBar"\s*>\s*false\s*<\/item>/, `${name}: support windowActionBar=false`);
    assert.match(block, /<item\s+name="windowNoTitle"\s*>\s*true\s*<\/item>/, `${name}: support windowNoTitle=true`);
    // The platform attributes are what the framework decor reads; without them
    // PhoneWindow keeps inflating android:id/action_bar_container.
    assert.match(block, /<item\s+name="android:windowActionBar"\s*>\s*false\s*<\/item>/, `${name}: platform android:windowActionBar=false`);
    assert.match(block, /<item\s+name="android:windowNoTitle"\s*>\s*true\s*<\/item>/, `${name}: platform android:windowNoTitle=true`);
  }
});
