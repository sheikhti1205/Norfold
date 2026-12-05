import { Capacitor } from "@capacitor/core";

/**
 * A browser tab reserved inside the click that will eventually need it.
 *
 * A Telegram link is produced by an async token request. A popup opened after
 * that await no longer carries the user's gesture, so desktop browsers block it
 * and the control looks inert. Reserving the tab synchronously and navigating
 * it once the link exists keeps the flow working. Native opens the in-app
 * browser instead and needs no reservation.
 */
export function reserveExternalWindow(): Window | null {
  if (typeof window === "undefined" || typeof window.open !== "function") return null;
  if (Capacitor.isNativePlatform()) return null;
  try {
    return window.open("", "_blank");
  } catch {
    return null;
  }
}

/** Close a reserved tab that will never be navigated. */
export function closeExternalWindow(reserved: Window | null): void {
  try {
    reserved?.close();
  } catch {
    // Already closed by the reader.
  }
}

/**
 * Navigate the reserved tab, or fall back to the caller's opener: the in-app
 * browser on native, or the browser's own popup when the reservation was
 * refused. A tab closed while the link was being created also falls back.
 */
export async function openExternalWindow(
  reserved: Window | null,
  url: string,
  fallback: (url: string) => Promise<void>,
): Promise<void> {
  if (reserved) {
    try {
      reserved.location.replace(url);
      return;
    } catch {
      // The reader closed the tab before the link arrived.
    }
  }
  await fallback(url);
}
