import { useId } from "react";
import { AlertCircle, CheckCircle2, Download, Settings2, ShieldCheck, Smartphone, XCircle } from "lucide-react";
import { Button } from "./Button";
import { SettingIconTile, type SettingIconTone } from "./settings";
import type { AppUpdateState } from "../services/updates/native";

/** Bytes are bytes: the row quotes the native counter, never a percentage alone. */
export function formatUpdateSize(bytes: number): string {
  return `${(Math.max(0, bytes) / 1_000_000).toFixed(1)} MB`;
}

function outcome(state: AppUpdateState, downloadable: boolean): string {
  switch (state.kind) {
    case "idle": return "";
    case "downloading": return "Downloading update… You can keep using Norfold.";
    case "verifying": return "Checking the update before it can be installed…";
    case "ready": return "Download checked. Install when you're ready; Android will ask you to confirm.";
    case "needs-permission": return "Android asks you to allow updates from Norfold. Open Android settings, allow it if you choose, then return here and tap Install update.";
    case "needs-confirmation": return "Continue to Android to confirm the update. If its confirmation was closed, cancel here and try again.";
    case "installing": return "Waiting for Android. Follow its installation prompt, or cancel to abandon it.";
    case "installed": return "This device is running the updated app. Your existing data stays in place.";
    case "cancelled": return downloadable
      ? "Update cancelled. You can download it again when you're ready."
      : "Update cancelled. Check for updates again when you're ready.";
    case "failed": return ["network","interrupted","expired"].includes(state.code)
      ? "The connection dropped during the download. Try again."
      : state.code === "storage" ? "There isn't enough free space for this update. Free some space and try again."
        : ["permission","installer"].includes(state.code)
          ? "Android needs permission to install updates from Norfold. Allow it, then try again."
          : ["signature","identity","integrity","compatibility","version"].includes(state.code)
            ? "This build can't be installed over the current app. Check for updates again."
            : ["origin","metadata"].includes(state.code)
              ? "This update couldn't be verified. Check for updates again."
              : "The update couldn't finish. You can check again or retry the download.";
  }
}

function jobTitle(state: AppUpdateState, versionName: string | undefined): string {
  switch (state.kind) {
    case "idle": return "";
    case "downloading": return versionName ? `Downloading ${versionName}` : "Downloading update";
    case "verifying": return versionName ? `Checking ${versionName}` : "Checking update";
    case "ready": return versionName ? `Ready to install ${versionName}` : "Ready to install";
    case "needs-permission": return "Permission needed";
    case "needs-confirmation": return versionName ? `Confirm installation of ${versionName}` : "Confirm installation";
    case "installing": return versionName ? `Installing ${versionName}` : "Installing update";
    case "installed": return versionName ? `${versionName} installed` : "Update installed";
    case "cancelled": return versionName ? `${versionName} download cancelled` : "Update cancelled";
    case "failed": return versionName ? `${versionName} couldn't finish` : "Update couldn't finish";
  }
}

function jobIcon(state: AppUpdateState) {
  switch (state.kind) {
    case "downloading": return Download;
    case "verifying": return ShieldCheck;
    case "ready":
    case "installed": return CheckCircle2;
    case "needs-permission": return Settings2;
    case "needs-confirmation":
    case "installing": return Smartphone;
    case "cancelled": return XCircle;
    case "failed": return AlertCircle;
    case "idle": return Download;
  }
}

function jobTone(state: AppUpdateState): SettingIconTone {
  if (state.kind === "failed") return "danger";
  if (state.kind === "needs-permission" || state.kind === "needs-confirmation") return "warning";
  if (state.kind === "ready" || state.kind === "installed") return "success";
  return "neutral";
}

/**
 * The running transfer/check, written once beside the row it belongs to.
 *
 * The byte counter is deliberately outside `role="status"`: the status sentence
 * changes per phase, while the counter changes per byte and is read on demand.
 */
function transferDetail(state: AppUpdateState, bytes: number | undefined): string | null {
  if (state.kind === "downloading") {
    const percent = state.total > 0 ? Math.floor(100 * state.received / state.total) : 0;
    return `${formatUpdateSize(state.received)} of ${formatUpdateSize(state.total)} · ${percent}%`;
  }
  if ((state.kind === "verifying" || state.kind === "ready" || state.kind === "installing")
    && bytes !== undefined && bytes > 0) {
    return `${formatUpdateSize(bytes)} downloaded`;
  }
  return null;
}

type JobAction = { label: string; run: () => void; text?: boolean };

/**
 * The full action set for a phase, returned as a list so an escape is never
 * dropped for space. Android cancels any active job and abandons its owned
 * installer session (`AppUpdateEngine.cancel`), so every live phase keeps a
 * cancellation. Needs-permission is reversible, so it keeps both the Settings
 * escape and an explicit Install retry beside its Cancel.
 */
function jobActions(
  state: AppUpdateState,
  handlers: { install: () => void; cancel: () => void; permission: () => void; retry: () => void },
  cancelledRetryLabel: string,
): JobAction[] {
  switch (state.kind) {
    case "idle": return [];
    case "downloading": return [{ label: "Cancel download", run: handlers.cancel, text: true }];
    case "verifying": return [{ label: "Cancel update", run: handlers.cancel, text: true }];
    case "ready": return [
      { label: "Install update", run: handlers.install },
      { label: "Cancel update", run: handlers.cancel, text: true },
    ];
    case "needs-permission": return [
      { label: "Open Android settings", run: handlers.permission },
      { label: "Install update", run: handlers.install, text: true },
      { label: "Cancel update", run: handlers.cancel, text: true },
    ];
    case "needs-confirmation": return [
      { label: "Continue installation", run: handlers.install },
      { label: "Cancel update", run: handlers.cancel, text: true },
    ];
    case "installing": return [{ label: "Cancel update", run: handlers.cancel, text: true }];
    case "installed": return [];
    case "cancelled": return [{ label: cancelledRetryLabel, run: handlers.retry }];
    case "failed": return state.retryable ? [{ label: "Try again", run: handlers.retry }] : [];
  }
}

/**
 * Inline status, not a blocking modal or a second download owner.
 *
 * The row replaces the Download action in place, so the operation never moves to
 * a separate progress group: the same icon/copy/action anatomy carries every
 * phase. Verification is an indeterminate glyph, never a borrowed percentage;
 * the transfer bar exists only while bytes are actually moving.
 */
export function UpdateJob({state,versionName,bytes,downloadable=false,onInstall,onCancel,onPermission,onRetry}: {
  state: AppUpdateState;
  versionName?: string;
  bytes?: number;
  /** Whether the catalogue still offers a matching artifact for the retry. */
  downloadable?: boolean;
  onInstall:()=>void; onCancel:()=>void; onPermission:()=>void; onRetry:()=>void;
}) {
  const id = useId();
  if (state.kind === "idle") return null;
  const actions = jobActions(
    state,
    { install: onInstall, cancel: onCancel, permission: onPermission, retry: onRetry },
    // A stale artifact means the honest recovery is a fresh check, not a
    // download button that would do nothing.
    downloadable ? "Download again" : "Check again",
  );
  const detail = transferDetail(state, bytes);
  return <div className="fb-settings-row fb-update-job" data-testid="update-job" data-kind={state.kind}
    aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}>
    <SettingIconTile
      icon={jobIcon(state)}
      tone={jobTone(state)}
      iconClassName={state.kind === "verifying" ? "fb-updates-spin" : undefined}
    />
    <span className="fb-settings-row-copy">
      <span id={`${id}-title`} className="fb-settings-row-title">{jobTitle(state, versionName)}</span>
      <span id={`${id}-description`} className="fb-settings-row-description">
        <span role="status" className="fb-update-job-status">{outcome(state, downloadable)}</span>
        {detail !== null ? <span className="fb-update-job-detail">{detail}</span> : null}
        {state.kind === "downloading" ? <progress
          aria-label="Update download"
          className="fb-update-job-progress"
          max={state.total}
          value={state.received}
        /> : null}
      </span>
    </span>
    {actions.length > 0 ? <span className="fb-update-job-actions">
      {actions.map((action) => <Button
        key={action.label}
        variant={action.text ? "text" : undefined}
        className="fb-update-job-action"
        onClick={action.run}
      >{action.label}</Button>)}
    </span> : null}
  </div>;
}
