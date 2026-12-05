import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { Capacitor } from "@capacitor/core";
import { Download } from "lucide-react";
import { AdaptiveTaskSurface } from "./AdaptiveTaskSurface";
import { Button } from "./Button";
import { SettingIconTile } from "./settings";
import { useAppIdle } from "../hooks/appIdle";
import { claimUpdatePrompt, checkForUpdates, refreshInstalledUpdates, dismissUpdate, setUpdateIdle, useUpdateSnapshot } from "../services/updates/runtime";
import { useDistribution } from "../services/updates/distribution";
import { releaseNoteFor } from "../services/updates/releaseNotes";
import type { AndroidRelease } from "../services/updates/types";

/**
 * The ONLY unsolicited update surface.
 *
 * It opens only when the controller says a prompt is allowed (reader opted in,
 * release not dismissed) AND the app is genuinely idle: no dialog, no focused
 * editor, visible document.
 *
 * The shown release is latched locally rather than read from `pending` on every
 * render. Opening the dialog itself registers a modal layer, so the app stops
 * being idle the instant it appears, so deriving the render from `pending` would
 * unmount the dialog that just opened it. The latch keeps it open until the
 * reader acts; Escape, back, outside-click, "Later" and "See what's new" all
 * dismiss durably, so the same release never asks again.
 */
export function UpdatePrompt() {
  const snapshot = useUpdateSnapshot();
  const distribution = useDistribution();
  const { pathname } = useLocation();
  const idle = useAppIdle(pathname);
  const navigate = useNavigate();
  const [shown, setShown] = useState<AndroidRelease | null>(null);
  // Web is deployed, not installed: there is no update to check or offer there.
  const native = Capacitor.isNativePlatform();

  useEffect(() => {
    // Check once when the app launches and propose the
    // build. Force skips the background interval so minutes-old builds appear.
    // A Play build never offers an update: Play installs it (policy 9888379).
    // A web build has no installer, so it never polls in the first place.
    if (!native) return;
    void refreshInstalledUpdates().then(() => checkForUpdates(true));
  }, [native]);

  useEffect(() => { setShown(null); }, [pathname]);

  useEffect(() => {
    setUpdateIdle(idle);
  }, [idle]);

  useEffect(() => {
    if (!native || !idle || shown !== null) return;
    if (snapshot.pending !== null) setShown(claimUpdatePrompt());
  }, [idle, shown, snapshot.pending, native]);

  if (import.meta.env.VITE_NORFOLD_PLAY_BUILD === true || shown === null || !native || distribution?.distribution === "play") return null;

  const dismiss = () => {
    dismissUpdate(shown.id);
    setShown(null);
  };

  return (
    <AdaptiveTaskSurface
      open
      title="Update available"
      onClose={dismiss}
      width="compact"
      footer={
        <>
          <Button variant="text" onClick={dismiss}>
            Later
          </Button>
          <Button
            onClick={() => {
              dismiss();
              navigate("/settings/updates");
            }}
          >
            See what's new
          </Button>
        </>
      }
    >
      {/* One build and one purpose line: the version appears once, and the
          title already says "available", so no badge repeats either. The only
          choices stay in the footer. */}
      <div className="flex items-center gap-3" data-testid="update-prompt-availability">
        <SettingIconTile icon={Download} tone="warning" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-medium text-on-surface">Norfold {shown.versionName}</span>
          <span className="text-xs text-on-surface-variant">Download and install from Updates. Nothing changes until you choose.</span>
        </span>
      </div>
      <p className="mt-3 text-sm text-on-surface-variant" data-testid="update-prompt-summary">
        {releaseNoteFor(shown.versionName)?.about
          ?? "A newer build of Norfold is ready. Open Updates to see what changed."}
      </p>
    </AdaptiveTaskSurface>
  );
}
