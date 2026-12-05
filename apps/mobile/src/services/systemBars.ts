/**
 * Android system-bar preference and bar-icon appearance.
 *
 * The native `NorfoldSystemBars` plugin persists both choices and MainActivity
 * owns the single window and controller mutation; this bridge is web-safe and
 * never throws into React. On the web every read is `null` and every write is a
 * no-op, so the Appearance switch still renders and persists locally without
 * pretending to change a browser, and the theme observer stays harmless.
 */
import { Capacitor, registerPlugin } from "@capacitor/core";

interface NativeSystemBars {
  getDisplayCutout(): Promise<{ top?: number }>;
  isImmersive(): Promise<{ enabled?: boolean }>;
  setImmersive(options: { enabled: boolean }): Promise<{ enabled?: boolean }>;
  setBarAppearance(options: { darkBackground: boolean }): Promise<{ darkBackground?: boolean }>;
}

let bridge: NativeSystemBars | null = null;
let cutoutRequest = 0;

function nativeBridge(): NativeSystemBars | null {
  // The probe itself throws when the bridge is absent or partially mocked.
  try {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "android") return null;
    return (bridge ??= registerPlugin<NativeSystemBars>("NorfoldSystemBars"));
  } catch {
    return null;
  }
}

/** True only on an Android build where the plugin can answer. */
export function isImmersiveSupported(): boolean {
  return nativeBridge() !== null;
}

export async function syncDisplayCutout(): Promise<void> {
  const native = nativeBridge();
  if (!native) return;
  const request = ++cutoutRequest;
  let top: number | undefined;
  try {
    top = (await native.getDisplayCutout())?.top;
  } catch {
    // Older native bridges cannot measure the cutout for CSS.
  }
  if (request !== cutoutRequest) return;
  const style = document.documentElement.style;
  if (typeof top === "number" && Number.isFinite(top) && top >= 0) {
    style.setProperty("--fb-display-cutout-top", `${top}px`);
  } else {
    style.removeProperty("--fb-display-cutout-top");
  }
}

/** Native value, or `null` when unsupported or unavailable. Never throws. */
export async function readImmersive(): Promise<boolean | null> {
  const native = nativeBridge();
  if (!native) return null;
  try {
    const result = await native.isImmersive();
    return typeof result?.enabled === "boolean" ? result.enabled : null;
  } catch {
    return null;
  }
}

/** Persist and apply immediately; resolves the applied value, or `null` off-device. */
export async function writeImmersive(enabled: boolean): Promise<boolean | null> {
  const native = nativeBridge();
  if (!native) return null;
  try {
    const result = await native.setImmersive({ enabled });
    if (result?.enabled === true) void syncDisplayCutout();
    return typeof result?.enabled === "boolean" ? result.enabled : null;
  } catch {
    return null;
  }
}

/**
 * Push the resolved app theme to the native bar icons. `darkBackground` is the
 * app's own resolution (the `dark` class), never the OS theme: a light override
 * on a dark device still needs dark icons. Resolves the applied value, or
 * `null` off-device or when the bridge answers nothing. Never throws.
 */
export async function syncAppearance(darkBackground: boolean): Promise<boolean | null> {
  const native = nativeBridge();
  if (!native) return null;
  try {
    const result = await native.setBarAppearance({ darkBackground });
    return typeof result?.darkBackground === "boolean" ? result.darkBackground : null;
  } catch {
    return null;
  }
}

/** Test-only reset so each suite starts from a clean bridge cache. */
export function resetSystemBarsForTests(): void {
  bridge = null;
  cutoutRequest += 1;
}
