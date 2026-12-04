import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { Check, CloudUpload } from "lucide-react";
import { Button } from "./Button";
import { announce } from "./LiveRegion";
import { useShouldReduceMotion } from "./uiMotion";
import { DriveAuthError } from "../services/messaging/driveAuth";
import { driveBackup } from "../services/messaging/backupRuntime";
import type { BackupAdmission, BackupStatus } from "../services/messaging/backupService";

/** How long the compact completion stays visible before the card leaves. */
export const BACKUP_PROMPT_DONE_MS = 1600;

/** After consent, an upload failure is not a connection failure. */
function firstPassFailure(result: { kind: "failed"; reason: string }): string {
  const notFinished = (why: string) => `Google Drive is connected, but the first backup didn't finish. ${why}`;
  switch (result.reason) {
    case "account":
      return "This device can't use the backup key. Sign in again, then try backup.";
    case "storage":
      return notFinished("Check available storage, then try again.");
    case "throttled":
      return notFinished("Google Drive asked us to wait. Try again later.");
    case "provider":
      return notFinished("Google Drive rejected the upload. Try again; if it keeps happening, contact support.");
    case "device-limit":
      return "The device backup limit has been reached. Contact support for help.";
    case "snapshot":
      return notFinished("Norfold couldn't read your chats on this device. Your existing backup was left as it was.");
    case "integrity":
      return notFinished("Your existing backup was left untouched.");
    case "offline":
      return notFinished("Check your connection and try again.");
    default:
      return notFinished("Please try again.");
  }
}

/** A refusal to connect is not the same as a pass that was allowed and failed. */
function connectionFailure(result: { auth?: "denied" | "failed" | "native" | "unconfigured" }): string {
  switch (result.auth) {
    case "denied":
      return "Google Drive access wasn't granted. You can try again, or set up backup later from Backup settings.";
    case "native":
      return "Drive backup isn't available on this device.";
    case "unconfigured":
      return "Drive backup isn't configured for this build.";
    default:
      return "Google Drive couldn't be reached. Try again.";
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/**
 * The live step of the first pass, using the service's own measured phase.
 * Indeterminate by design: the total upload size is not known before the
 * snapshot is read and sealed, so a percentage here would be invented. The
 * acknowledged byte count is shown as a fact, never as a fraction.
 */
function promptStage(status: BackupStatus | null): string | null {
  if (!status || status.kind !== "running" || status.operation === "restore") return null;
  switch (status.stage) {
    case "authorization": return "Waiting for Google Drive permission…";
    case "policy": case "account-key": case "prepare": return "Preparing your backup…";
    case "drive-list": case "drive-read": return "Checking your Drive…";
    case "history-read": return "Collecting your chats…";
    case "history-merge": return "Checking your saved chats…";
    case "chunks": return "Encrypting and uploading your chats…";
    case "media": return "Uploading photos and files…";
    case "manifest": case "finishing": return "Finishing your backup…";
    case "cleanup": case "drive-delete": return "Tidying older parts…";
    default: return "Preparing your backup…";
  }
}

/**
 * The one optional backup prompt.
 *
 * It appears once, only after a real history exists, and only while the user has
 * not decided. "Not now" is remembered; the feature stays reachable from
 * Settings. Connecting here authorizes Google Drive for backup only — never a
 * Norfold sign-in — so the Google account may differ from the Norfold account.
 *
 * The first pass keeps this one card from consent through commit: the status
 * line survives message-count changes, a successful pass paints a compact
 * completion before leaving, and a result that belongs to another account is
 * discarded instead of hiding or completing this one.
 */
export function BackupPrompt({ sequences }: { sequences: number }) {
  const backup = useMemo(() => driveBackup(), []);
  const reduced = useShouldReduceMotion();
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const attempted = useRef(false);
  const attemptSequence = useRef(0);
  const attemptedAdmission = useRef<number | null>(null);
  const attemptedKey = useRef<string | null>(null);
  const busyRef = useRef(false);
  const doneRef = useRef(false);
  const mounted = useRef(true);
  const context = useRef<string | null>(null);
  const stageRef = useRef<string | null>(null);
  const sequencesRef = useRef(sequences);
  sequencesRef.current = sequences;
  busyRef.current = busy;
  doneRef.current = done;

  const currentKey = () => (
    typeof backup.inventoryKey === "function" ? backup.inventoryKey() : null
  );

  const currentAdmission = (): BackupAdmission | null => (
    typeof backup.admission === "function" ? backup.admission() : null
  );

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // A new message changes `sequences`; it must not hide a card that is busy with
  // the first pass, already completed, or showing the result of a user attempt.
  useEffect(() => {
    if (busyRef.current || doneRef.current || attempted.current) return;
    setShow(backup.promptDecision(sequences) === "show");
  }, [backup, sequences]);

  // One status listener for the card. It also notices a different Norfold
  // account or Drive connection and drops the previous attempt's local state.
  useEffect(() => {
    let active = true;
    context.current = currentKey();
    const sync = () => {
      if (!active) return;
      const key = currentKey();
      const admission = currentAdmission();
      // A connect adopts the generation its own consent created. That is not an
      // account/Drive switch: only this admission's id may keep the card busy.
      const adopting = busyRef.current && attemptedAdmission.current !== null
        && admission !== null && admission.id === attemptedAdmission.current
        && admission.kind === "connect" && admission.key === key;
      if (key !== context.current) {
        if (adopting) {
          context.current = key;
          attemptedKey.current = key;
        } else {
          context.current = key;
          attemptSequence.current++;
          attemptedAdmission.current = null;
          attemptedKey.current = null;
          attempted.current = false;
          stageRef.current = null;
          busyRef.current = false;
          setBusy(false);
          setDone(false);
          setError(null);
          setShow(backup.promptDecision(sequencesRef.current) === "show");
        }
      }
      // A chat suite or an early mount may not provide the status port yet; an
      // optional prompt must never take the conversation list down with it.
      if (typeof backup.status === "function") {
        const next = backup.status();
        setStatus(next);
        // Keep the last real step while a pass is between admitted phases, so a
        // final publish cannot flash the pre-run fallback for a frame.
        if (busyRef.current) {
          const text = promptStage(next);
          if (text) stageRef.current = text;
        }
      }
    };
    sync();
    const stop = typeof backup.subscribe === "function" ? backup.subscribe(sync) : undefined;
    return () => { active = false; stop?.(); };
  }, [backup]);

  // Show the real completion for a moment instead of vanishing on commit.
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => { if (mounted.current) setShow(false); }, BACKUP_PROMPT_DONE_MS);
    return () => clearTimeout(timer);
  }, [done]);

  if (!show) return null;

  const connect = async () => {
    if (busyRef.current || done) return;
    const attempt = ++attemptSequence.current;
    const isCurrent = () => mounted.current && attemptSequence.current === attempt;
    attempted.current = true;
    busyRef.current = true;
    const started = currentKey();
    attemptedAdmission.current = null;
    attemptedKey.current = started;
    stageRef.current = "Getting ready to back up…";
    setBusy(true);
    setError(null);
    try {
      const beforeAdmission = currentAdmission()?.id ?? null;
      const pending = backup.connect();
      const afterAdmission = currentAdmission();
      // Only an admission this click actually created may claim its new
      // generation; joining another surface's pass never does.
      attemptedAdmission.current = beforeAdmission === null && afterAdmission
        ? afterAdmission.id : null;
      const result = await pending;
      // A switched account or Drive connection owns a different prompt; a late
      // result must not complete or hide this one, and must not leave the new
      // account's card stuck in a busy state. The only accepted change is the
      // generation this exact connect admitted, recorded by the listener.
      if (!isCurrent()) return;
      if (currentKey() !== attemptedKey.current) {
        attempted.current = false;
        attemptedAdmission.current = null;
        attemptedKey.current = null;
        busyRef.current = false;
        setBusy(false);
        return;
      }
      if (result.kind === "committed") {
        attemptedAdmission.current = null;
        setDone(true);
        announce("Backup complete. Your chats and photos are saved in your Google Drive.");
        return;
      }
      setError(result.kind === "needs-connection" ? connectionFailure(result)
        : result.kind === "skipped"
          ? "Backup didn't finish. Open Backup settings to check its status."
          : result.kind === "failed" ? firstPassFailure(result)
            : "Backup didn't finish. Open Backup settings to check its status.");
    } catch (err) {
      if (!isCurrent()) return;
      if (currentKey() !== attemptedKey.current) {
        attempted.current = false;
        attemptedAdmission.current = null;
        attemptedKey.current = null;
        busyRef.current = false;
        setBusy(false);
        return;
      }
      setError(err instanceof DriveAuthError ? err.message
        : "Google Drive could not be connected. Try again.");
    } finally {
      if (isCurrent() && currentKey() === attemptedKey.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const notNow = () => {
    setError(null);
    if (backup.dismissPrompt()) {
      setShow(false);
      return;
    }
    // Never hide a choice that was not stored: say that the prompt will return.
    setError("Norfold couldn't save that choice, so this prompt will appear again. You can also set up backup from Backup settings.");
  };

  if (done) {
    return (
      <section className="fb-chat-backup-prompt" data-done="true" aria-labelledby="backup-prompt-title">
        <div className="fb-chat-backup-main">
          <span aria-hidden="true" className="fb-chat-backup-icon"><Check size={18} /></span>
          <div>
            <h2 id="backup-prompt-title">Backup complete</h2>
            <p>Your chats and photos are saved in your Google Drive.</p>
          </div>
        </div>
      </section>
    );
  }

  const stage = busy ? promptStage(status) ?? stageRef.current : null;
  const uploaded = busy && status?.kind === "running" && status.operation !== "restore"
    && status.uploadedBytes !== undefined && status.uploadedBytes > 0
    ? `${formatBytes(status.uploadedBytes)} uploaded` : null;

  return (
    <section className="fb-chat-backup-prompt" aria-labelledby="backup-prompt-title">
      <div className="fb-chat-backup-main">
        <span aria-hidden="true" className="fb-chat-backup-icon"><CloudUpload size={18} /></span>
        <div>
          <h2 id="backup-prompt-title">Back up your chats</h2>
          <p>
            An encrypted copy of your chats, photos and files is stored in Google Drive so you can
            restore them on another device. Your Norfold account holds the key, and the Google account
            can be different from your Norfold sign-in.
          </p>
        </div>
      </div>
      {stage ? (
        <div className="fb-chat-backup-stage">
          <p role="status">{stage}{uploaded ? ` · ${uploaded}` : null}</p>
          <div
            className="fb-chat-backup-progress"
            role="progressbar"
            aria-label="First backup"
            data-reduced={reduced ? "true" : undefined}
          />
        </div>
      ) : null}
      {error ? <p role="alert" className="fb-chat-backup-error">{error}</p> : null}
      <div className="fb-chat-backup-actions">
        <Button loading={busy} onClick={() => void connect()}>Connect Google Drive</Button>
        <Button variant="text" disabled={busy} onClick={notNow}>Not now</Button>
        <Link to="/settings/backup" className="fb-chat-backup-settings">Backup settings</Link>
      </div>
    </section>
  );
}
