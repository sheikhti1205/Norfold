import { createContext, useContext, useLayoutEffect } from "react";

/**
 * True while the settings tree is mounted inside the floating settings window.
 *
 * The window owns the single settings search affordance: one icon in its top
 * bar, opening a top-attached field over the tree. A hosted page must never
 * paint a second in-page field, otherwise the surface shows two search entries.
 *
 * This is presentation context, not authorisation: it says where the tree is
 * drawn, never who may see it.
 */
export const SettingsWindowHost = createContext(false);
export const SettingsWindowQuery = createContext<string | null>(null);

/** Whether the calling settings page is rendered inside the floating window. */
export function useSettingsWindowHosted(): boolean {
  return useContext(SettingsWindowHost);
}

/**
 * Publishes a hosted page's title into the window chrome.
 *
 * The window's top bar is the one visible title and the dialog's accessible
 * name. A page rendered there keeps only a focus target, so the same name is
 * never announced twice, but the window must not say "Settings" while the
 * reader is inside Notifications.
 */
export const SettingsWindowTitle = createContext<((title: string | null) => void) | null>(null);

/** Reports this page's title to the hosting window; a no-op elsewhere. */
export function useReportSettingsWindowTitle(title: string): void {
  const report = useContext(SettingsWindowTitle);
  // Layout effect: the window has already painted its previous title, so the
  // new page's name must land before the next paint rather than a frame after.
  useLayoutEffect(() => {
    if (!report) return;
    report(title);
    return () => report(null);
  }, [report, title]);
}
