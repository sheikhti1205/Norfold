/**
 * Optional encrypted Drive backup: policy, scheduling and the restore path.
 *
 * Drive is durable backup, never foreground transport and never authority. A
 * pass uploads only when the user enabled backup and something changed (or a
 * daily compaction is due); failures back off exponentially with Google's own
 * retry delay respected. A restored snapshot is merged through the ordinary
 * local import, so suppressions still win and the caller must re-sync current
 * conversation heads before trusting stale bodies.
 */
import type { HistorySnapshot } from "./history";
import {
  downloadBackup, inspectBackupInventory, uploadBackup, BackupDriveError, type BackupDriveStore,
  type BackupInventoryEntry, type BackupManifest, type BackupUsage, isBackupName,
} from "./backupDrive";
import { importBackupKey, BackupCryptoError } from "./backupCrypto";
import { BackupError } from "./backup";
import { ApiError } from "../session";
import { DriveAuthError } from "./driveAuth";
import type { BackupKeyMaterial } from "./backupKey";
import { DriveRestStore, DriveStoreError, type DriveProviderReason } from "./driveStore";
import type { DriveAccess, DriveAuthUnavailable } from "./driveAuth";
import { isUuid } from "./validation";

export const BACKUP_STATE_KEY = "norfold.drive.backup.v1";
export function backupStateKey(accountId: string): string {
  if (!isUuid(accountId)) throw new Error("Backup account is not ready");
  return `norfold.drive.backup.v2:${accountId}`;
}
/** Batch changed history every 5–15 minutes; never one upload per message. */
export const BACKUP_MIN_DELAY_MS = 5 * 60_000;
export const BACKUP_MAX_DELAY_MS = 15 * 60_000;
/** Compaction/snapshot refresh even when nothing changed. */
export const BACKUP_COMPACT_MS = 24 * 60 * 60_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 30 * 60_000;
/** "Meaningful chat data worth protecting" before the one optional prompt. */
export const BACKUP_PROMPT_MESSAGES = 20;

export interface BackupState {
  version: 2;
  accountId: string | null;
  enabled: boolean;
  prompted: boolean;
  dirtyRevision: number;
  uploadedRevision: number;
  lastUploadAt: number | null;
  nextAttemptAt: number | null;
  failures: number;
  generation: string | null;
  lastError: "auth" | "account" | "throttled" | "offline" | "provider" | "integrity" | "snapshot" | "storage" | "device-limit" | "other" | null;
}

export const EMPTY_BACKUP_STATE: BackupState = Object.freeze({
  version: 2, accountId: null, enabled: false, prompted: false,
  dirtyRevision: 0, uploadedRevision: 0, lastUploadAt: null,
  nextAttemptAt: null, failures: 0, generation: null, lastError: null,
});

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function parseBackupState(raw: unknown): BackupState {
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw) as unknown; } catch { return { ...EMPTY_BACKUP_STATE }; }
  }
  const value = object(raw);
  // The installation-global v1 policy has no proven account owner. Never
  // migrate its opt-in or green status onto whoever happens to sign in next.
  if (!value || value.version !== 2 || !isUuid(value.accountId)) return { ...EMPTY_BACKUP_STATE };
  const bool = (key: keyof BackupState) => value[key] === true;
  const time = (key: keyof BackupState) => {
    const entry = value[key];
    return typeof entry === "number" && Number.isSafeInteger(entry) && entry >= 0 ? entry : null;
  };
  const failures = typeof value.failures === "number" && Number.isSafeInteger(value.failures)
    && value.failures >= 0 && value.failures <= 64 ? value.failures : 0;
  const error = value.lastError;
  const dirtyRevision = time("dirtyRevision") ?? 0;
  const uploadedRevision = Math.min(time("uploadedRevision") ?? 0, dirtyRevision);
  return {
    version: 2, accountId: value.accountId as string,
    enabled: bool("enabled"), prompted: bool("prompted"), dirtyRevision, uploadedRevision,
    lastUploadAt: time("lastUploadAt"), nextAttemptAt: time("nextAttemptAt"),
    failures,
    generation: typeof value.generation === "string" ? value.generation : null,
    lastError: error === "auth" || error === "account" || error === "throttled" || error === "offline"
      || error === "other" || error === "provider" || error === "integrity" || error === "snapshot" || error === "storage" || error === "device-limit"
      ? error : null,
  };
}

/** Healthy batching interval, jittered inside the documented 5–15 minute band. */
export function healthyDelayMs(random: () => number = Math.random): number {
  return BACKUP_MIN_DELAY_MS + Math.floor(random() * (BACKUP_MAX_DELAY_MS - BACKUP_MIN_DELAY_MS));
}

/** Exponential backoff, never shorter than the provider's own retry delay. */
export function backoffDelayMs(failures: number, retryAfterMs = 0, random: () => number = Math.random): number {
  const exponent = Math.min(Math.max(failures, 1) - 1, 8);
  const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** exponent);
  return Math.max(retryAfterMs, base + Math.floor(random() * 0.25 * base));
}

type BackupReadiness =
  | { kind: "off" }
  | { kind: "unavailable"; reason: DriveAuthUnavailable }
  | { kind: "needs-connection" }
  | { kind: "running"; operation: "connect" | "upload" | "restore" }
  | { kind: "stopping" }
  | { kind: "waiting"; nextAttemptAt: number }
  | { kind: "up-to-date"; lastUploadAt: number }
  | { kind: "attention"; lastError: NonNullable<BackupState["lastError"]> };
export type BackupStatus = BackupReadiness & {
  /** Fixed stage/cause labels only. No errors, account/file ids, keys or tokens. */
  diagnostic?: BackupDiagnostic;
  /**
   * The live step of the admitted operation, using the same fixed labels as the
   * failure diagnostic. Present only while this process still owns the operation,
   * so a superseded pass cannot drive the surface.
   */
  stage?: BackupDiagnostic["stage"];
  /**
   * Encrypted bytes Drive has acknowledged for the live upload. There is no
   * total to divide by, so a surface must not render this as a percentage.
   */
  uploadedBytes?: number;
  lastUploadAt?: number;
  /** The durable opt-in. The surface must never infer this from an error kind. */
  enabled: boolean;
  /** Opt-out failed to persist; uploads stay vetoed for this process/account. */
  optOutPending?: true;
};

export interface BackupAuthPort {
  generation(): number;
  available(): boolean;
  unavailableReason(): DriveAuthUnavailable | null;
  current(): DriveAccess | null;
  authorize(signal?: AbortSignal): Promise<DriveAccess>;
  renew(signal?: AbortSignal): Promise<DriveAccess | null>;
  invalidate(token: string, signal?: AbortSignal): Promise<void>;
  forget(): void;
}

export type BackupLease = Readonly<{
  accountId: string;
  sessionGeneration: number;
  deviceId: string;
  driveGeneration: number;
  operationGeneration: number;
}>;

export type BackupOperationResult =
  | { kind: "committed"; lastUploadAt: number; snapshotRevision: number }
  | { kind: "restored"; messages: number; manifest: BackupManifest }
  | { kind: "skipped"; reason: "off" | "not-ready" | "superseded" }
  | { kind: "needs-connection"; auth?: "denied" | "failed" | "native" | "unconfigured" }
  | { kind: "failed"; reason: "offline" | "provider" | "throttled" | "integrity" | "snapshot" | "storage" | "device-limit" | "account" | "other" };

/** The context of the live admitted pass, including the generation it adopted. */
export type BackupAdmission = Readonly<{
  id: number;
  kind: "connect" | "upload" | "restore";
  key: string;
}>;

/** A read-only inventory; it never changes policy, history or Drive objects. */
export type BackupInventoryResult =
  | { kind: "listed"; backups: BackupInventoryEntry[]; readAt: number; usage: BackupUsage }
  | { kind: "busy" }
  | { kind: "needs-connection" }
  | { kind: "unavailable" }
  | { kind: "failed" };

export interface BackupDiagnostic {
  httpStatus?: number;
  providerReason?: DriveProviderReason;
  stage: "authorization" | "policy" | "account-key" | "prepare" | "chunks" | "media"
    | "manifest" | "cleanup" | "finishing" | "drive-list" | "drive-read"
    | "drive-delete" | "history-read" | "history-merge";
  cause: "unauthorized" | "throttled" | "unavailable" | "invalid" | "server" | "integrity" | "storage" | "auth" | "other";
  /**
   * A fixed internal code such as `backup: identity conflict`. Never a
   * provider message, an account/file id, a key or a token, so it is safe to
   * show inside the closed diagnostics disclosure.
   */
  detail?: string;
}

export interface BackupDeps {
  auth: BackupAuthPort;
  captureLease(): BackupLease | null;
  isCurrent(lease: BackupLease): boolean;
  key(lease: BackupLease): Promise<BackupKeyMaterial>;
  snapshot(lease: BackupLease): Promise<HistorySnapshot>;
  /** Bytes for the snapshot's attachments. Missing ids are evicted rows, not
   * failures: a backup records what still exists and never invents the rest. */
  media(lease: BackupLease, snapshot: HistorySnapshot): Promise<ReadonlyMap<string, ArrayBuffer>>;
  importSnapshot(lease: BackupLease, snapshot: HistorySnapshot,
    media?: ReadonlyMap<string, ArrayBuffer>): Promise<void>;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  now?: () => number;
  random?: () => number;
  /** Store factory; production uses Drive REST over the live token. */
  store?(auth: BackupAuthPort, signal: AbortSignal): BackupDriveStore;
}

export interface BackupUploadOutcome {
  uploaded: number;
  reused: number;
  removed: number;
}

function productionStore(auth: BackupAuthPort, signal: AbortSignal): BackupDriveStore {
  return new DriveRestStore({
    invalidate: value => auth.invalidate(value, signal),
    async token(force) {
      const access = (force ? await auth.renew() : auth.current() ?? await auth.renew());
      if (!access) throw new DriveStoreError("unauthorized");
      return access.token;
    },
  }, { signal });
}

type Operation = {
  id: number;
  kind: "connect" | "upload" | "restore";
  stage: BackupDiagnostic["stage"];
  lease: BackupLease;
  controller: AbortController;
  promise: Promise<BackupOperationResult>;
  /** Restore only: the installation whose manifest was chosen. Omitted = all. */
  restoreDeviceId?: string;
  /** Upload only: encrypted bytes Drive acknowledged in this pass. */
  writtenBytes?: number;
  /** Last byte count already painted, so a large attachment is not a paint storm. */
  publishedBytes?: number;
};

/**
 * A transient fence that never becomes the admitted pass.
 *
 * The inventory read uses the same current-context checks as an operation, but
 * it is not admitted, published, or addressable through `admission()`, so it
 * carries no admission id.
 */
type OperationFence = Omit<Operation, "id">;
class SupersededBackup extends Error {}
class BackupPolicyUnavailable extends Error {}

/** The durable context fence shared by the inventory and the live admission. */
function contextKey(lease: BackupLease): string {
  return `${lease.accountId}:${lease.sessionGeneration}:${lease.driveGeneration}`;
}

export class DriveBackup {
  private readonly states = new Map<string, BackupState>();
  private readonly diagnostics = new Map<string, BackupDiagnostic>();
  private readonly uploadVeto = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private operation: Operation | null = null;
  private operationGeneration = 0;
  private admissionSequence = 0;
  private disposed = false;
  private recoveredLease: string | null = null;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly storage: Pick<Storage, "getItem" | "setItem"> | null;
  private readonly store: (auth: BackupAuthPort, signal: AbortSignal) => BackupDriveStore;

  constructor(private readonly deps: BackupDeps) {
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.storage = deps.storage === undefined
      ? (typeof localStorage === "undefined" ? null : localStorage) : deps.storage;
    this.store = deps.store ?? productionStore;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private publish(): void {
    for (const listener of this.listeners) listener();
  }

  /** Runtime lifetime changes revoke transport immediately, then settle it. */
  reconcile(): void {
    if (this.operation && !this.current(this.operation)) this.operation.controller.abort();
    this.publish();
  }

  private capture(): BackupLease | null {
    if (this.disposed) return null;
    const lease = this.deps.captureLease();
    return lease && isUuid(lease.accountId) && isUuid(lease.deviceId)
      ? Object.freeze({ ...lease, operationGeneration: this.operationGeneration }) : null;
  }

  private current(op: OperationFence): boolean {
    return !this.disposed && !op.controller.signal.aborted
      && op.lease.operationGeneration === this.operationGeneration
      && op.lease.driveGeneration === this.deps.auth.generation()
      && this.deps.isCurrent(op.lease);
  }

  private assertCurrent(op: OperationFence): void {
    if (!this.current(op)) {
      op.controller.abort();
      throw new SupersededBackup();
    }
  }

  /**
   * Advance a live operation's fixed step. Repaint only on a real change so a
   * long upload does not re-render the surface once per chunk.
   */
  private advanceStage(op: OperationFence, stage: BackupDiagnostic["stage"]): void {
    if (op.stage === stage) return;
    op.stage = stage;
    if (this.operation === op) this.publish();
  }

  /**
   * Record a measured upload step. Repaint on a real phase change, and at most
   * once per 512 KiB within a phase, so a media blob with many parts neither
   * re-renders per part nor hides the byte count. The number is reported, not a
   * percentage: the pass cannot know its total before it has sealed the snapshot.
   */
  private reportProgress(op: Operation, stage: BackupDiagnostic["stage"], writtenBytes: number): void {
    const changed = op.stage !== stage;
    op.stage = stage;
    op.writtenBytes = writtenBytes;
    if (this.operation !== op) return;
    if (changed || writtenBytes - (op.publishedBytes ?? 0) >= 512 * 1024) {
      op.publishedBytes = writtenBytes;
      this.publish();
    }
  }

  private state(accountId: string): BackupState {
    let state = this.states.get(accountId);
    if (!state) {
      try {
        const parsed = parseBackupState(this.storage?.getItem(backupStateKey(accountId)) ?? null);
        state = parsed.accountId === accountId ? parsed : { ...EMPTY_BACKUP_STATE, accountId };
        // A fresh process cannot know which changes happened before a crash.
        // Preserve the historical receipt but conservatively require a pass.
        if (state.enabled) state = { ...state, dirtyRevision: state.dirtyRevision + 1 };
      } catch {
        state = { ...EMPTY_BACKUP_STATE, accountId, lastError: "storage" };
      }
      this.states.set(accountId, state);
    }
    return state;
  }

  /** The persisted policy, safe to render (no tokens, keys or file ids). */
  status(): BackupStatus {
    const readiness = this.readiness();
    const lease = this.capture();
    const state = lease ? this.state(lease.accountId) : null;
    return { ...readiness, enabled: state?.enabled ?? false,
      // Only the live owner exposes its step; a stopping or superseded operation
      // must not look like it is still progressing.
      ...(this.operation && this.current(this.operation) ? { stage: this.operation.stage } : {}),
      ...(this.operation && this.current(this.operation) && this.operation.kind !== "restore"
        && this.operation.writtenBytes !== undefined ? { uploadedBytes: this.operation.writtenBytes } : {}),
      ...(lease && state?.lastError && this.diagnostics.has(lease.accountId)
        ? { diagnostic: { ...this.diagnostics.get(lease.accountId)! } } : {}),
      ...(lease && this.uploadVeto.has(lease.accountId) ? { optOutPending: true as const } : {}),
      ...(state?.lastUploadAt == null ? {} : { lastUploadAt: state.lastUploadAt }) };
  }

  /**
   * Non-secret local fence for read-only surfaces. It changes with the Norfold
   * account/session and the Drive connection generation, so a listing that
   * resolves for an old context can be recognised and discarded instead of
   * replacing a newer account's list. It is deliberately not part of `status()`
   * so no consumer can mistake it for renderable state.
   */
  inventoryKey(): string | null {
    const lease = this.capture();
    return lease ? contextKey(lease) : null;
  }

  /**
   * The live admitted pass and the context it currently owns. This lets a
   * surface distinguish the generation its own connect adopted from an
   * unrelated Drive switch. It is null once the pass stops being current, so a
   * superseded attempt cannot claim a newer connection.
   */
  admission(): BackupAdmission | null {
    const op = this.operation;
    if (!op || !this.current(op)) return null;
    return Object.freeze({ id: op.id, kind: op.kind, key: contextKey(op.lease) });
  }

  private readiness(): BackupReadiness {
    if (!this.deps.auth.available()) {
      return { kind: "unavailable", reason: this.deps.auth.unavailableReason() ?? "unconfigured" };
    }
    const lease = this.capture();
    if (!lease) return { kind: "off" };
    if (this.operation) return this.current(this.operation)
      ? { kind: "running", operation: this.operation.kind } : { kind: "stopping" };
    const state = this.state(lease.accountId);
    // A disabled policy is off regardless of any stale warning: a storage error
    // must never make a switch look enabled, nor resurrect the opt-in.
    if (!state.enabled) return { kind: "off" };
    if (this.uploadVeto.has(lease.accountId)) return { kind: "attention", lastError: "storage" };
    if (state.lastError === "storage") return { kind: "attention", lastError: "storage" };
    // Expiry is not revoked consent. The scheduled pass first asks the native
    // grant owner to renew; only a failed renewal earns a reconnect action.
    if (state.lastError === "auth") return { kind: "needs-connection" };
    if (state.lastError) return { kind: "attention", lastError: state.lastError };
    if (!this.deps.auth.current()) return { kind: "waiting", nextAttemptAt: state.nextAttemptAt ?? this.now() };
    if (state.lastUploadAt !== null && state.dirtyRevision === state.uploadedRevision) {
      return { kind: "up-to-date", lastUploadAt: state.lastUploadAt };
    }
    return state.nextAttemptAt !== null && state.nextAttemptAt > this.now()
      ? { kind: "waiting", nextAttemptAt: state.nextAttemptAt }
      : { kind: "waiting", nextAttemptAt: this.now() };
  }

  /** Show the one optional prompt only for a real, meaningful history. */
  promptDecision(messageCount: number): "show" | null {
    const lease = this.capture();
    if (!lease) return null;
    const state = this.state(lease.accountId);
    if (state.prompted || state.enabled || state.lastError === "storage") return null;
    if (!this.deps.auth.available()) return null;
    return messageCount >= BACKUP_PROMPT_MESSAGES ? "show" : null;
  }

  /**
   * Remember the decision for this account and report whether it was actually
   * stored. A denied write must not hide the prompt behind a choice that will
   * not survive the next launch.
   */
  dismissPrompt(): boolean {
    const lease = this.capture();
    return lease ? this.persist(lease.accountId, { prompted: true }) : false;
  }

  /** Opt in: ask Google once, then run a full first pass. */
  connect(): Promise<BackupOperationResult> {
    return this.admit("connect");
  }

  disable(): boolean {
    // Keep the authorization: the user may turn backup back on without another
    // consent, and nothing is uploaded while disabled.
    const lease = this.capture();
    if (lease) this.uploadVeto.add(lease.accountId);
    this.revoke();
    if (!lease) return false;
    const saved = this.persist(lease.accountId, { enabled: false, nextAttemptAt: null, lastError: null, failures: 0 });
    if (saved) { this.uploadVeto.delete(lease.accountId); this.publish(); }
    return saved;
  }

  forget(): void {
    this.disable();
    this.deps.auth.forget();
  }

  /** Canonical sign-out/account-runtime disposal. Keep committed policy/history. */
  dispose(): void {
    this.revoke();
    this.disposed = true;
    this.publish();
  }

  /** End this runtime lease, but retain admission until dispatched work settles. */
  cancel(): void { this.revoke(); }

  private revoke(): void {
    this.operationGeneration++;
    this.operation?.controller.abort();
    this.publish();
  }

  /** Mark history changed; a later tick uploads it in one batch. */
  markDirty(): void {
    const lease = this.capture();
    if (!lease) return;
    const state = this.state(lease.accountId);
    if (!state.enabled) return;
    this.persist(lease.accountId, { dirtyRevision: state.dirtyRevision + 1 });
  }

  /** A scheduled pass. Never throws: the scheduler persists the next attempt. */
  tick(): Promise<BackupOperationResult> {
    const lease = this.capture();
    if (!lease) return Promise.resolve({ kind: "skipped", reason: "not-ready" });
    const state = this.state(lease.accountId);
    if (!state.enabled || this.uploadVeto.has(lease.accountId)) return Promise.resolve({ kind: "skipped", reason: "off" });
    if (state.nextAttemptAt !== null && state.nextAttemptAt > this.now()) {
      return Promise.resolve({ kind: "skipped", reason: "not-ready" });
    }
    const due = state.dirtyRevision > state.uploadedRevision || state.lastUploadAt === null
      || this.now() - state.lastUploadAt >= BACKUP_COMPACT_MS;
    if (!due && state.lastError === null) return Promise.resolve({ kind: "skipped", reason: "not-ready" });
    return this.admit("upload");
  }

  /** Upload now because the user asked, ignoring the batching delay. */
  uploadNow(): Promise<BackupOperationResult> {
    return this.admit("upload");
  }

  /**
   * Restore every installation's manifest, or one chosen installation's
   * backup. A chosen backup is still merged through the ordinary import, so it
   * adds content and never deletes what is already here.
   */
  restore(deviceId?: string): Promise<BackupOperationResult> {
    return this.admit("restore", deviceId);
  }

  /**
   * Read-only backup inventory for the settings screen: manifest summaries
   * only, no chunks, no writes. It refuses while another pass is admitted so a
   * listing cannot race a restore or an upload.
   */
  async inspect(): Promise<BackupInventoryResult> {
    if (this.disposed) return { kind: "unavailable" };
    if (this.operation) return { kind: "busy" };
    const lease = this.capture();
    if (!lease) return { kind: "unavailable" };
    if (!this.deps.auth.available()) return { kind: "unavailable" };
    const op: OperationFence = {
      kind: "restore", stage: "authorization", lease,
      controller: new AbortController(), promise: Promise.resolve({ kind: "skipped", reason: "not-ready" }),
    };
    try {
      // Silent renewal only: a listing must never open a consent window.
      const access = this.deps.auth.current() ?? await this.deps.auth.renew(op.controller.signal);
      this.assertCurrent(op);
      if (!access) return { kind: "needs-connection" };
      const material = await this.deps.key(op.lease);
      this.assertCurrent(op);
      if (material.accountId !== op.lease.accountId) return { kind: "failed" };
      const key = await importBackupKey(material.generation, material.keyHex);
      const { entries: backups, usage } = await inspectBackupInventory({
        store: this.fencedStore(op), key, scope: op.lease,
      });
      this.assertCurrent(op);
      return { kind: "listed", backups, readAt: this.now(), usage };
    } catch {
      return this.current(op) ? { kind: "failed" } : { kind: "busy" };
    }
  }

  private admit(kind: Operation["kind"], restoreDeviceId?: string): Promise<BackupOperationResult> {
    if (this.operation) {
      // Only equivalent current upload requests can join the admitted pass.
      return kind === "upload" && this.operation.kind !== "restore" && this.current(this.operation)
        ? this.operation.promise : Promise.resolve({ kind: "skipped", reason: "not-ready" });
    }
    const lease = this.capture();
    if (!lease) return Promise.resolve({ kind: "skipped", reason: "not-ready" });
    if (kind === "upload" && (!this.state(lease.accountId).enabled || this.uploadVeto.has(lease.accountId))) {
      return Promise.resolve({ kind: "skipped", reason: "off" });
    }
    const op: Operation = { id: ++this.admissionSequence, kind, lease, stage: "authorization", controller: new AbortController(), promise: Promise.resolve({ kind: "skipped", reason: "not-ready" }),
      ...(restoreDeviceId ? { restoreDeviceId } : {}) };
    this.operation = op;
    op.promise = Promise.resolve().then(() => this.execute(op)).finally(() => {
      if (this.operation === op) this.operation = null;
      this.publish();
    });
    this.publish();
    return op.promise;
  }

  private async execute(op: Operation): Promise<BackupOperationResult> {
    try {
      this.assertCurrent(op);
      this.diagnostics.delete(op.lease.accountId);
      if (op.kind === "connect") {
        const consent = this.deps.auth.current() ? Promise.resolve()
          : this.deps.auth.authorize(op.controller.signal);
        // Explicit consent may select a different Drive connection. Adopt only
        // the synchronous generation of this admitted request, never a late
        // generation after disconnect/another connection has revoked it.
        const adopted = this.deps.auth.generation();
        if (adopted !== op.lease.driveGeneration) {
          op.lease = Object.freeze({ ...op.lease, driveGeneration: adopted });
          // Surfaces must see the context change while this pass still owns it,
          // so they can adopt this exact admission rather than treat it as an
          // unrelated connection switch.
          this.publish();
        }
        await consent;
        this.assertCurrent(op);
        const state = this.state(op.lease.accountId);
        if (!this.persist(op.lease.accountId, { enabled: true, prompted: true,
          dirtyRevision: state.dirtyRevision + 1, failures: 0, lastError: null, nextAttemptAt: null })) {
          throw new BackupPolicyUnavailable();
        }
        this.uploadVeto.delete(op.lease.accountId);
      }
      const access = this.deps.auth.current() ?? await this.deps.auth.renew(op.controller.signal);
      this.assertCurrent(op);
      if (!access) throw new DriveStoreError("unauthorized");
      // Do not reach Drive with a dirty revision which cannot be persisted.
      // A successful retry can clear the storage warning, never the revisions.
      this.advanceStage(op, "policy");
      if (!this.persist(op.lease.accountId, { lastError: null })) throw new BackupPolicyUnavailable();
      this.advanceStage(op, "account-key");
      const material = await this.deps.key(op.lease);
      this.assertCurrent(op);
      if (material.accountId !== op.lease.accountId) throw new BackupDriveError("backup: account mismatch");
      // A different key generation cannot open this account's committed objects.
      // Rebuilding automatically would overwrite or abandon a recoverable backup,
      // so this stays a visible repair-needed state until rotation is authorized.
      const knownGeneration = this.state(op.lease.accountId).generation;
      if (knownGeneration !== null && knownGeneration !== material.generation) {
        throw new BackupDriveError("backup: key generation changed");
      }
      const key = await importBackupKey(material.generation, material.keyHex);
      this.assertCurrent(op);
      const store = this.fencedStore(op);
      if (op.kind === "restore") {
        this.advanceStage(op, "drive-read");
        const restored = await downloadBackup({ store, key, scope: op.lease, deviceId: op.restoreDeviceId });
        this.assertCurrent(op);
        this.advanceStage(op, "history-merge");
        await this.deps.importSnapshot(op.lease, restored.snapshot, restored.media);
        this.assertCurrent(op);
        this.advanceStage(op, "finishing");
        const state = this.state(op.lease.accountId);
        if (!this.persist(op.lease.accountId, { dirtyRevision: state.dirtyRevision + 1,
          generation: material.generation })) throw new BackupPolicyUnavailable();
        return { kind: "restored", manifest: restored.manifest, messages: restored.snapshot.messages.length };
      }
      const recoveryLease = JSON.stringify([op.lease.accountId, op.lease.deviceId,
        op.lease.sessionGeneration, op.lease.driveGeneration]);
      // First pass after opening/reconnecting restores the union BEFORE upload.
      // Mailbox ACK removes temporary server bodies; Drive may now be the only
      // recoverable copy. Never replace it with a smaller fresh-install snapshot.
      if (op.kind === "connect" || this.recoveredLease !== recoveryLease) {
        this.advanceStage(op, "drive-list");
        const files = await store.list();
        this.assertCurrent(op);
        if (files.some(file => isBackupName(file.name, op.lease.accountId) && file.name.includes(".manifest."))) {
          this.advanceStage(op, "drive-read");
          const restored = await downloadBackup({ store, key, scope: op.lease });
          this.assertCurrent(op);
          this.advanceStage(op, "history-merge");
          await this.deps.importSnapshot(op.lease, restored.snapshot, restored.media);
          this.assertCurrent(op);
        }
      }
      const snapshotRevision = this.state(op.lease.accountId).dirtyRevision;
      this.advanceStage(op, "history-read");
      const snapshot = await this.deps.snapshot(op.lease);
      this.assertCurrent(op);
      const media = await this.deps.media(op.lease, snapshot);
      this.assertCurrent(op);
      this.advanceStage(op, "prepare");
      await uploadBackup({ store, key, scope: op.lease, snapshot, media, now: this.now(),
        onProgress: progress => this.reportProgress(op, progress.stage, progress.writtenBytes) });
      this.assertCurrent(op);
      // The manifest and cleanup are durable before this receipt write; the
      // success is published only after it, never while the pass is still finishing.
      this.advanceStage(op, "finishing");
      const next = this.now() + healthyDelayMs(this.random);
      if (!this.persist(op.lease.accountId, { uploadedRevision: snapshotRevision,
        lastUploadAt: this.now(), nextAttemptAt: next,
        failures: 0, lastError: null, generation: material.generation })) throw new BackupPolicyUnavailable();
      this.recoveredLease = recoveryLease;
      return { kind: "committed", lastUploadAt: this.now(), snapshotRevision };
    } catch (error) {
      if (!this.current(op) || error instanceof SupersededBackup) return { kind: "skipped", reason: "superseded" };
      this.diagnostics.set(op.lease.accountId, { stage: op.stage,
        ...(error instanceof DriveStoreError && error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
        ...(error instanceof DriveStoreError && error.providerReason !== undefined ? { providerReason: error.providerReason } : {}),
        ...(error instanceof BackupError || error instanceof BackupCryptoError
          || error instanceof BackupDriveError ? { detail: error.code } : {}),
        cause: error instanceof DriveStoreError ? error.kind
          : error instanceof ApiError ? "server"
          : error instanceof BackupError || error instanceof BackupCryptoError
            || error instanceof BackupDriveError ? "integrity"
          : error instanceof BackupPolicyUnavailable ? "storage"
          : error instanceof DriveAuthError ? "auth" : "other" });
      return this.recordFailure(op.lease.accountId, error);
    }
  }

  private fencedStore(op: OperationFence): BackupDriveStore {
    const auth: BackupAuthPort = { ...this.deps.auth,
      current: () => { this.assertCurrent(op); return this.deps.auth.current(); },
      renew: async () => {
        this.assertCurrent(op);
        const access = await this.deps.auth.renew(op.controller.signal);
        this.assertCurrent(op);
        return access;
      },
    };
    const store = this.store(auth, op.controller.signal);
    return {
      // Listing belongs to whatever phase the caller is in (prepare/read), so it
      // does not overwrite a measured phase. Reads and deletes are their own.
      list: async () => { this.assertCurrent(op); const result = await store.list(); this.assertCurrent(op); return result; },
      // A restore is reading the backup itself; an upload reads its own previous
      // manifest as part of preparation, so it must not flip the label back to
      // "checking your Drive" between measured upload phases.
      read: async id => {
        this.assertCurrent(op);
        if (op.kind === "restore") this.advanceStage(op, "drive-read");
        const result = await store.read(id);
        this.assertCurrent(op);
        return result;
      },
      write: async file => { this.assertCurrent(op); const result = await store.write(file); this.assertCurrent(op); return result; },
      remove: async id => { this.assertCurrent(op); this.advanceStage(op, "drive-delete"); await store.remove(id); this.assertCurrent(op); },
    };
  }

  private recordFailure(accountId: string, error: unknown): BackupOperationResult {
    const failures = Math.min(this.state(accountId).failures + 1, 64);
    let lastError: NonNullable<BackupState["lastError"]> = "other", retryAfter = 0;
    let authFailure: "denied" | "failed" | "native" | "unconfigured" | undefined;
    if (error instanceof DriveStoreError) {
      retryAfter = error.kind === "throttled" ? error.retryAfterMs : 0;
      lastError = error.kind === "throttled" ? "throttled"
        : error.kind === "unauthorized" ? "auth" : error.kind === "invalid" ? "provider" : "offline";
    } else if (error instanceof BackupCryptoError) {
      lastError = "integrity";
    } else if (error instanceof BackupDriveError) {
      // An unreadable local history is not a broken backup: name it separately
      // so the surface can say the existing backup was left untouched.
      lastError = error.code === "backup: device limit reached; remove an old device backup before adding another" ? "device-limit"
        : error.code === "backup: empty snapshot" || error.code === "backup: incomplete snapshot" ? "snapshot" : "integrity";
    } else if (error instanceof BackupError) {
      // A snapshot that contradicts local history (for example two different
      // records for one id) is an integrity failure, not a transient one.
      lastError = "integrity";
    } else if (error instanceof BackupPolicyUnavailable) {
      lastError = "storage";
    } else if (error instanceof DriveAuthError) {
      // A refused or unavailable Google consent cannot be fixed by retrying the
      // pass; the user has to reconnect (or this build cannot consent at all).
      // Keep the exact kind so the surface can tell a cancelled window from a
      // build that cannot ask at all.
      lastError = "auth";
      authFailure = error.kind;
    } else if (error instanceof ApiError) {
      // The backup key is admission-gated. A removed/rebound installation or a
      // signed-out session needs Norfold sign-in, not another connection retry.
      lastError = error.status === 401 || error.status === 403 ? "account" : "other";
    }
    if (!this.persist(accountId, { failures, lastError,
      nextAttemptAt: this.now() + backoffDelayMs(failures, retryAfter, this.random) })) lastError = "storage";
    return lastError === "auth"
      ? { kind: "needs-connection", ...(authFailure ? { auth: authFailure } : {}) }
      : { kind: "failed", reason: lastError };
  }

  private persist(accountId: string, patch: Partial<BackupState>): boolean {
    const previous = this.state(accountId), next = { ...previous, ...patch };
    try {
      if (!this.storage) throw new BackupPolicyUnavailable();
      {
        const raw = JSON.stringify(next), key = backupStateKey(accountId);
        this.storage.setItem(key, raw);
        if (this.storage.getItem(key) !== raw) throw new BackupPolicyUnavailable();
      }
      this.states.set(accountId, next);
      this.publish();
      return true;
    } catch {
      // Keep uncertain changes retryable; neither an opt-in, a disable nor a
      // clean receipt is accepted after a denied/quota/ignored policy write.
      this.states.set(accountId, { ...previous,
        dirtyRevision: Math.max(previous.dirtyRevision, next.dirtyRevision), lastError: "storage" });
      this.publish();
      return false;
    }
  }
}
