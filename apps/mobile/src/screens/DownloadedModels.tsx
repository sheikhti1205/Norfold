import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Archive, Cpu, Search, Sparkles, Trash2, type LucideIcon } from "lucide-react";
import { ConfirmDialog } from "../components/AdaptiveTaskSurface";
import { Button } from "../components/Button";
import { SettingIconTile, SettingsGroup, SettingsPage, SettingsRow } from "../components/settings";
import { getApplicationAi } from "../services/ai/applicationAi";
import type { ModelDescriptor } from "../services/ai/modelDescriptors";
import { acquisitionBytes } from "../services/ai/modelSupply";
import {
  localOperationNotice, localSearchHelperView, megabytes, olderGenerativeDownloads, useLocalIntelligenceService,
  type LocalAssetAction, type LocalIntelligenceService,
} from "../services/ai/localIntelligenceView";
import "./DownloadedModels.css";

/**
 * One settings row with a trailing control.
 *
 * `SettingsRow` deliberately has no action slot: every row it renders is a
 * single focusable target. A download row needs the lifecycle control beside
 * the state, so this composes the same row anatomy (`fb-settings-row`, the
 * shared icon tile, title and secondary styles) instead of nesting a control
 * inside a link or button. No second card style is introduced.
 */
function ModelRow({ icon, iconClassName, title, state, size, guidance, progress, action }: {
  icon: LucideIcon;
  /** Styles the glyph itself when the row's operation is indeterminate. */
  iconClassName?: string;
  title: string;
  state?: ReactNode;
  /** Download size or transfer position; joins the state on the secondary line. */
  size?: string | null;
  /** A recovery step for a settled failure, never a documentation block. */
  guidance?: string | null;
  /**
   * Always rendered while supplied, so the row keeps the same geometry whether
   * or not a transfer is running. The percentage stays in the visible state
   * text, which is part of the row's accessible description.
   */
  progress?: { label: string; value: number | null; active: boolean } | null;
  action?: ReactNode;
}) {
  const id = useId();
  return <div className="fb-settings-row fb-model-row" aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}>
    <SettingIconTile icon={icon} iconClassName={iconClassName} />
    <span className="fb-settings-row-copy">
      <span id={`${id}-title`} className="fb-settings-row-title">{title}</span>
      <span id={`${id}-description`} className="fb-settings-row-description">
        {state != null && <span className="fb-model-row-state">{state}</span>}
        {size && <span className="fb-model-row-size">{state != null ? " · " : ""}{size}</span>}
        {guidance && <span className="fb-model-row-guidance">{guidance}</span>}
        {progress && <progress
          aria-hidden="true"
          aria-label={progress.label}
          className="fb-model-row-progress"
          max={100}
          value={progress.active ? (progress.value ?? undefined) : 0}
          data-idle={progress.active ? undefined : ""}
        />}
      </span>
    </span>
    {action != null && <span className="fb-model-row-action">{action}</span>}
  </div>;
}

/** Shared helper row; the two screens read and act on the same lifecycle. */
export function LocalSearchHelperRow({ service, descriptor, phase, onRemove, onBusyChange }: {
  service: LocalIntelligenceService;
  descriptor: ModelDescriptor | undefined;
  phase: "checking" | "ready" | "storage-unverified" | "failed";
  onRemove?: () => void;
  /**
   * The device is busy with this row's operation.
   *
   * The row knows it is busy from the CLICK, while the transfer itself is
   * registered by the device a tick later. A surface that offers a way out
   * around this row (the Search offer) has to hear about the whole window,
   * or it would offer to dismiss a download the device has already started.
   */
  onBusyChange?: (busy: boolean) => void;
}) {
  const [pending, setPending] = useState<LocalAssetAction | null>(null);
  const [retrying, setRetrying] = useState(false);
  const operation = useRef(0);
  /** How many operations are in flight at once (overlapping actions count). */
  const busyOperations = useRef(0);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const modelId = descriptor?.modelId;
  const status = modelId ? service.manager.statusOf(modelId) : undefined;
  const view = descriptor ? localSearchHelperView(descriptor, status, service.notice(descriptor.modelId)) : null;
  const compatibility = modelId ? service.compatibility(modelId) : undefined;
  const supported = service.android && compatibility?.compatible === true;
  const available = phase === "ready" && supported;
  const locked = retrying || (pending !== null && pending !== "download") || (modelId !== undefined && service.busy(modelId));
  // An unreadable model store must not strand the user: removal is a
  // canonical, file-level action that still works when the status read
  // failed, so it stays offered in that phase.
  const removable = (view?.removable ?? false) || phase === "storage-unverified";
  // The device verdict belongs on the state line, not on a second line that
  // contradicts it. A verified file stays "Installed" even when this device
  // cannot run it — both facts in one honest line.
  const state = phase === "checking" ? "Checking downloads…"
    : phase === "failed" ? "Couldn't check downloads. Try reopening Norfold."
      : phase === "storage-unverified" ? "Couldn't check the downloaded files on this device."
        : !descriptor ? "Unavailable in this app."
          : !service.android ? "Downloads need the Android app."
            : !supported
              ? view?.installed
                ? "Installed · unavailable on this device"
                : compatibility?.state === "unknown" ? "Norfold couldn't check this device."
                  : "The helper needs a 64-bit ARM Android device."
              : view?.state ?? "Unavailable in this app.";
  // The size belongs on the row's secondary line. Before installing it is the
  // download's size; during a transfer the exact position replaces it; once
  // installed it is storage used. An unsupported or unreadable store makes no
  // size claim at all.
  const size = !available || !view ? null
    : view.installed ? `${view.downloadSize} on this device`
      : view.transferDetail?.replace(/ downloaded$/, "") ?? view.downloadSize;
  const active = status?.download === "downloading" || status?.download === "paused";
  // A queued or verifying file has no percentage to tell: the task glyph turns
  // instead, and the transfer bar rests until bytes move again.
  const checking = status?.download === "queued" || status?.download === "verifying";
  const progress = {
    label: "Local search helper download progress",
    value: view?.progress ?? null,
    active,
  };

  function run(action: LocalAssetAction) {
    if (!modelId || locked) return;
    const id = ++operation.current;
    setPending(action); setError(null); setFeedback(null);
    // The device is busy with this row's operation from the click onward, so
    // the surface around it hears about the whole window. Overlapping
    // operations are counted, not toggled: the row stays busy until the LAST
    // one settles.
    busyOperations.current += 1;
    onBusyChange?.(true);
    void service[action](modelId).then(() => {
      if (action === "verify" && service.manager.statusOf(modelId)?.checksumVerified) setFeedback("Downloaded file checked.");
    }).catch((reason: unknown) => {
      setError(localOperationNotice(reason instanceof Error ? reason.message : "unknown"));
    }).finally(() => {
      if (operation.current === id) setPending(null);
      busyOperations.current = Math.max(0, busyOperations.current - 1);
      onBusyChange?.(busyOperations.current > 0);
    });
  }

  function retryCompatibility() {
    if (locked) return;
    setRetrying(true);
    onBusyChange?.(true);
    void service.ensureCompatibility(true).finally(() => {
      setRetrying(false);
      onBusyChange?.(busyOperations.current > 0);
    });
  }

  // The action label never carries the size: "Download" is the action, the
  // size is a fact about the row.
  const primaryLabel = view?.primary?.label.replace(/\s·\s.*$/, "") ?? null;
  // A recovery sentence belongs to a settled state. A transfer in flight, or a
  // deliberate pause, is a state the row already names (the paused row offers
  // Resume); neither may grow a second line under the state, or the row would
  // change shape while it moves through its lifecycle. The sentence is also
  // dropped when the state line already says the same thing.
  const settled = !active && status?.download !== "queued" && status?.download !== "verifying";
  const guidance = available && settled && view?.notice && !view.notice.toLowerCase().includes(state.toLowerCase())
    ? view.notice : null;
  const primary = available && descriptor?.downloadable && view?.primary
    ? <Button variant="text" className="fb-model-row-action-button" disabled={locked} onClick={() => run(view.primary!.action)}>{primaryLabel}</Button>
    : null;
  const retry = phase === "ready" && service.android && compatibility?.state === "unknown"
    ? <Button variant="text" className="fb-model-row-action-button" disabled={locked} onClick={retryCompatibility}>Try again</Button>
    : null;
  const remove = service.android && removable && onRemove
    ? <button type="button" className="fb-icon-control fb-model-row-remove" aria-label="Remove local search helper" disabled={locked} onClick={onRemove}>
      <Trash2 size={18} aria-hidden="true" />
    </button>
    : null;
  const action = (primary || retry || remove) ? <>{primary}{retry}{remove}</> : null;

  return <>
    <ModelRow icon={Cpu} iconClassName={checking ? "fb-model-row-spin" : undefined}
      title="Local search helper" state={state} size={size}
      guidance={guidance} progress={progress} action={action} />
    {available && view?.installed && onRemove && <details className="fb-model-file-options">
      <summary>File options</summary>
      <Button variant="text" disabled={locked || pending !== null} onClick={() => run("verify")}>Check downloaded file</Button>
    </details>}
    {feedback && <p role="status" className="fb-model-row-status">{feedback}</p>}
    {error && <p role="alert" className="fb-model-row-status fb-model-row-error">{error}</p>}
  </>;
}

/** Runs after the shared sheet's exit, when the removed trigger no longer exists. */
function RemovalFocusReturn({ completed, target }: { completed: RefObject<boolean>; target: RefObject<HTMLParagraphElement | null> }) {
  useEffect(() => () => { if (completed.current) target.current?.focus(); }, [completed, target]);
  return null;
}

/** Device-owned storage; no account store or alternate downloader. */
export function DownloadedModels({ service = getApplicationAi(), backTo = "/settings/local-intelligence" }: {
  service?: LocalIntelligenceService;
  backTo?: string;
}) {
  const { helper, phase } = useLocalIntelligenceService(service);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removalKind, setRemovalKind] = useState<"helper" | "older">("helper");
  const olderDownloads = olderGenerativeDownloads(service);
  // Storage is measured from the tools this device actually holds: the helper
  // and any retired generative file whose own status is installed. A partial
  // or merely-present record is not an installed tool.
  const helperStatus = helper ? service.manager.statusOf(helper.modelId) : undefined;
  const installedTools = [
    ...(helper && helperStatus?.download === "installed" && helperStatus?.checksumVerified === true ? [helper] : []),
    ...olderDownloads.filter((download) => {
      const status = service.manager.statusOf(download.modelId);
      return status?.download === "installed" && status?.checksumVerified === true;
    }),
  ];
  const installedBytes = installedTools.map(acquisitionBytes);
  // A total only speaks for more than one tool: a single install already
  // states its size on its own row. Nothing is claimed before the download
  // check finishes, and an unreadable store makes no total claim either.
  const storageSummary = olderDownloads.length === 0
    ? null
    : phase === "storage-unverified" || phase === "failed" || installedBytes.some((bytes) => bytes <= 0)
      ? "Total storage use unavailable"
      : installedTools.length > 1
        ? `${megabytes(installedBytes.reduce((total, bytes) => total + bytes, 0))} on this device`
        : null;
  const [removing, setRemoving] = useState(false);
  const removingRef = useRef(false);
  const removalSucceeded = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const feedbackRef = useRef<HTMLParagraphElement>(null);

  function remove() {
    if (removingRef.current) return;
    const targets = removalKind === "helper" ? (helper ? [helper] : []) : olderDownloads;
    if (targets.length === 0) return;
    removingRef.current = true; setRemoving(true); setError(null);
    void (async () => { for (const target of targets) await service.remove(target.modelId); })().then(() => {
      removalSucceeded.current = true;
      setConfirmRemove(false); setFeedback(removalKind === "helper"
        ? "Local search helper removed. Normal search is still available."
        : "Older downloads removed. Your local search helper is unchanged.");
    }).catch((reason: unknown) => {
      setError(localOperationNotice(reason instanceof Error ? reason.message : "unknown"));
    }).finally(() => { removingRef.current = false; setRemoving(false); });
  }

  function confirm(kind: "helper" | "older") {
    removalSucceeded.current = false; setError(null); setFeedback(null);
    setRemovalKind(kind); setConfirmRemove(true);
  }

  return <>
    <div inert={confirmRemove || undefined}>
      <SettingsPage title="Downloaded models" description="Manage the local tools stored on this device. They stay when you sign out." backTo={backTo} backLabel="Back to Local intelligence">
        <SettingsGroup title="Smart Search" description="Understands search phrases and helps with report text and categories.">
          <LocalSearchHelperRow service={service} descriptor={helper} phase={phase} onRemove={() => confirm("helper")} />
        </SettingsGroup>
        <SettingsGroup title="Possible Matches">
          <SettingsRow title="Text-based suggestions" icon={Search}
            description={service.android ? "Uses text, category, date and location. Photo matching isn't available in this app yet." : "Text matching needs the Android app."} />
        </SettingsGroup>
        <SettingsGroup title="Built-in">
          <SettingsRow title="Semantic text matching" icon={Sparkles}
            description={service.android ? "Included with Norfold · Not removable separately" : "Included with the Android app · Unavailable here"} />
        </SettingsGroup>
        {phase !== "checking" && olderDownloads.length > 0 && <SettingsGroup title="Storage" description={storageSummary ?? undefined}>
          <ModelRow icon={Archive} title="Older downloads" guidance="Norfold no longer uses these. Removing them frees space."
            action={<Button variant="text" className="fb-model-row-action-button" onClick={() => confirm("older")}>Remove older downloads</Button>} />
        </SettingsGroup>}
        {feedback && <p ref={feedbackRef} tabIndex={-1} role="status" className="fb-model-row-status">{feedback}</p>}
      </SettingsPage>
    </div>
    <ConfirmDialog open={confirmRemove} title={removalKind === "helper" ? "Remove local search helper?" : "Remove older downloads?"} description={removalKind === "helper"
      ? "Normal search will still work. Smart Search and report text assistance, including category suggestions, will need another download."
      : "Your local search helper and saved reports stay. This only removes older on-device chat and photo tools."}
      confirmLabel={removalKind === "helper" ? "Remove helper" : "Remove older downloads"}
      cancelLabel={removalKind === "helper" ? "Keep helper" : "Keep downloads"}
      busy={removing}
      onConfirm={remove}
      onClose={() => { if (!removingRef.current) setConfirmRemove(false); }}>
      <RemovalFocusReturn completed={removalSucceeded} target={feedbackRef} />
      <p className="text-sm text-on-surface-variant">{removalKind === "helper" ? "This removes the helper's downloaded files and any unfinished download." : "Any unfinished downloads for these older tools are removed too."}</p>
      {error && <p role="alert" className="mt-2 text-sm text-error">{error}</p>}
    </ConfirmDialog>
  </>;
}
