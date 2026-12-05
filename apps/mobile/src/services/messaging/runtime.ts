import { Capacitor } from "@capacitor/core";
import { beginAppActivity } from "../appActivity";
import type {
  HistorySnapshot, ImportReport, MediaAttachment, OutboxEntry, StaticLocation, StoredHumanMessage, UnsentHold,
} from "./history";
import { normaliseSnapshot } from "./backup";
import type { MediaMetadata } from "./media";
import type { ConversationProjection, ConversationSummary } from "./conversationIndex";
import { openPlatformMessagingHistory, purgePlatformMessagingAccount, type PlatformMessagingHandle } from "./platformHistory";
import { beginMessagingAccountDeletion } from "./scopedMediaBytes";
import { createSupabaseMessagingSession } from "./supabaseSession";
import { isUuid, uuid } from "./validation";
import { markConversationPainted, markHintReceived, markHintRoute } from "./latency";
import { mergeRefresh, ticketFor, type RefreshMode, type RefreshTicket } from "./refreshTicket";
import { MESSAGING_SEND_DEADLINE_MS, type MessagingPreferences } from "./session";
import { onRealtime } from "../realtime";
import { getSupabaseBackendUrl } from "../supabaseClient";
import { createPeerHistoryOwner } from "./peerHistoryOwner";
import { logError } from "../../utils/log";

export interface MessagingThreadSync {
  conversationId: string;
  mode: "checking" | "ready" | "soft" | "blocking" | "error";
  missing: number | null;
  /** Why a blocking gate blocks. `gap` means this device is behind by more than
   * the soft allowance and the reconciliation is restoring the missing
   * messages; it is not a failure. */
  reason?: "unknown" | "authority" | "integrity" | "state" | "gap";
  /** UI must finish this post-reconciliation durable read before interaction. */
  appliedRevision?: number;
}

export interface MessagingRuntimeSnapshot {
  /** Durable storage is readable even while enrollment/network startup waits. */
  localReady?: boolean;
  /** Whole-app restore hold. Separate leases prevent one job releasing another. */
  restoration?: { source: "backup" | "history"; missing: number } | null;
  accountId: string | null;
  status: "closed" | "opening" | "ready" | "offline" | "error";
  conversations: ConversationSummary[];
  /** The projection set a chat action may act under. A routine focus/visibility/
   * online refresh keeps the last accepted rows and publishes them as a new
   * record (same row objects) for the length of its network read, so a row,
   * label or action does not grey out until the pass returns; the pass's
   * terminal frame then replaces them with the freshly read set. Explicit
   * mutation (mute/pin/relationship/clear/preference), offline, error and
   * account change revoke them (`null`) outright because those are exactly the
   * moments an old affordance must not be offered. Retained rows are not
   * freshness: a read, receipt, send or media decision captures the record it
   * saw and is fenced by that identity plus `authorityVersion`, so work captured
   * before a routine pass throws "context changed" instead of acting on rows
   * that pass has already superseded. Cached local projections are separate. */
  currentProjections: Readonly<Record<string, ConversationProjection>> | null;
  /** Last accepted projection set, retained only to keep presentation stable:
   * a routine focus/visibility/online refresh can then leave a row, label or
   * filter rendered instead of unmounting it for the length of a network pass.
   * It is never authority. Sends, reads, receipts, media work and block/end
   * actions must still check `currentProjections` and `threadSync`, so a stale
   * display can never re-enable an action. Cleared by account switch, offline,
   * error and every relationship/preference/clear mutation. */
  displayProjections?: Readonly<Record<string, ConversationProjection>> | null;
  /** Ephemeral active-thread gate. Only durable session reconciliation unlocks it. */
  threadSync: MessagingThreadSync | null;
  error: string | null;
  /** Invalidates consumer thread reads after local persistence or synchronization. */
  revision: number;
}

export const EMPTY_MESSAGING_SNAPSHOT: MessagingRuntimeSnapshot = Object.freeze({
  accountId: null, status: "closed", conversations: [], currentProjections: null, displayProjections: null,
  threadSync: null, restoration: null, error: null, revision: 0,
});

type Session = ReturnType<typeof createSupabaseMessagingSession>;
/**
 * Everything a thread read was authorized to publish under. The result carries
 * this back so a caller never mistakes a read fenced for an older thread lease,
 * a revoked authority or a superseded hint for coverage of its own request.
 */
interface ReceiveRequest {
  conversationId: string;
  /** The watched-thread lease captured when the request was made, or null. */
  lease: { conversationId: string } | null;
  authorityVersion: number;
  generation: number;
  /** Monotonic per-owner request sequence; a newer hint supersedes an older read. */
  seq: number;
  /**
   * A hint started this read, so the conversation it names is the only one the
   * wake is about. Only that read may ask the server for the head and the page
   * together; a send or a lease pass keeps the ordinary two-exchange reconcile.
   */
  direct: boolean;
}
/** What one single-flight thread read managed to publish. */
interface ReceiveResult {
  /** The request this result actually describes (its lease, authority, seq). */
  request: ReceiveRequest;
  /** The watched thread it captured was still open and received its ready gate. */
  gated: boolean;
  /** This call's own read failed; the ordinary pass owns the error and retry. */
  failed: boolean;
  /** A history frame was published, so the rows are newly visible. */
  published: boolean;
  /**
   * The account-wide summary materialisation this read handed off after it
   * published its frame. The rows are already visible; a caller that must not
   * act on the list before it follows them awaits this.
   */
  settled?: Promise<void>;
}
/** The one receive in flight for an owner, shared by hints and the ordinary pass. */
interface ReceiveOperation {
  request: ReceiveRequest;
  promise: Promise<ReceiveResult>;
}
function receiveResult(request: ReceiveRequest,
  state: { gated?: boolean; failed?: boolean; published?: boolean; settled?: Promise<void> } = {}): ReceiveResult {
  return { request, gated: state.gated ?? false,
    failed: state.failed ?? false, published: state.published ?? false, settled: state.settled };
}
export interface MessagingThreadState {
  messages: StoredHumanMessage[]; outbox: OutboxEntry[]; media: MediaAttachment[];
}
interface Owner {
  peers?:ReturnType<typeof createPeerHistoryOwner>;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryAttempts: number;
  historyRevision: number;
  threadCache: Map<string, { revision: number; value?: MessagingThreadState; pending?: Promise<MessagingThreadState> }>;
  restorations: Map<symbol, { source: "backup" | "history"; missing: number }>;
  /**
   * The one restore hold the sheet shows. The mailbox drain that recovers what
   * arrived while this device was not running and the open thread's gate that
   * names the prefix replay announce the same restore and overlap, so one hold
   * spans both instead of the sheet dropping between them.
   */
  restoreHold: { finish: () => void; drain: boolean; gate: boolean; pending: boolean } | null;
  handle: PlatformMessagingHandle;
  session: Session;
  generation: number;
  refreshing: Promise<void> | null;
  /**
   * A hint that arrived while a pass was already running. Full outranks fast:
   * a relationship/authority pass must never be downgraded by a message hint.
   * A ticket may also carry the conversation the hint named, but only while the
   * followed-up pass may stay scoped to it (see `mergeRefresh`).
   */
  pendingRefresh: RefreshTicket | null;
  /** REGISTER has completed for this owner; SYNC is only valid after it. */
  started: boolean;
  authorityVersion: number;
  activeThread: { conversationId: string } | null;
  /**
   * The evidence that last bought an automatic peer look, per conversation. A
   * body this device's mailbox cannot carry can stay missing forever, so "still
   * missing" is not new information and must not restart the peer exchange on
   * every pass. One record per conversation, because a single slot would be
   * evicted by whichever threaded looked last and re-buy the other's look.
   */
  repairEvidence: Map<string, string>;
  /**
   * The single-flight receive: the one thread read currently painting, or null.
   * The ordinary pass and a hint share this operation, so a hint that arrives
   * while a read runs joins it instead of starting a second one.
   */
  receiving: ReceiveOperation | null;
  /**
   * One coalesced follow-up for a conversation that is not the watched thread,
   * newest wins. A receive is idempotent toward the current head, so the newest
   * request supersedes a stale one instead of appending behind it; ordinary
   * mailbox recovery still re-reads the other conversations.
   */
  pendingReceive: ReceiveRequest | null;
  /**
   * The current watched lease still owes a read the running operation did not
   * cover. Tracked separately from `pendingReceive` so a hint for another
   * conversation can never shed the thread the reader is actually on. It holds
   * the whole request, not a flag: a retained hint must keep the `direct` lane
   * it arrived on, or the follow-up silently degrades to the two-exchange
   * reconcile the hint exists to avoid.
   */
  leaseReceive: ReceiveRequest | null;
  /**
   * Requests the single-flight operation could not cover, each waiting for the
   * read that does. Without this a parked hint could only be pushed into the
   * next pass: nobody held a promise that said "this row is not painted yet".
   */
  receiveWaiters: Array<{ request: ReceiveRequest; resolve: (result: ReceiveResult) => void }>;
  /** Monotonic hint generation; lets a newer hint supersede a read it joined. */
  receiveSeq: number;
  /**
   * The account-wide summary materialisation a receive handed off after it
   * published its frame. One runs at a time; the newest request replaces the
   * parked one, because each run re-reads the whole account under the revision
   * current when it retires. This is what keeps the receive lane free: a frame
   * publishes rows that are already durable, and the scan of every conversation
   * then costs the next coalesced hint nothing.
   */
  summaryWork: Promise<void> | null;
  /** The newest materialisation waiting for the one in flight to retire. */
  pendingSummary: (() => Promise<void>) | null;
  /**
   * Increments on every thread gate this owner publishes. A pass records it at
   * start, so a failure from an older pass cannot overwrite a newer result.
   */
  threadGateVersion: number;
  /**
   * Receipts a receive committed but did not wait on. The lane paints first; the
   * ordinary pass settles them inside its own budget, or the lane makes one
   * attempt on exit when no pass is running. Never a second retry schedule — a
   * lost receipt is redelivered by the next state sync.
   */
  deferredAcks: (() => Promise<void>)[];
  detach: () => void;
}

/**
 * The conversation a hint may scope its pass to, or undefined for "treat this
 * exactly like a content-free wake".
 *
 * A targeted pass skips the account-wide projection read, so it is only valid
 * for a conversation this account already knows and only after the first full
 * pass has established projections. An absent, unknown or foreign id therefore
 * falls back to today's account-wide fast pass rather than guessing.
 */
function conversationTarget(owner: Owner, value: unknown): string | undefined {
  if (!owner.started || snapshot.status !== "ready" || !isUuid(value)) return undefined;
  if (snapshot.currentProjections?.[value] !== undefined) return value;
  return snapshot.conversations.some((row) => row.conversationId === value) ? value : undefined;
}

let snapshot = EMPTY_MESSAGING_SNAPSHOT;
let generation = 0;
let desiredAccount: string | null = null;
let desiredSession: string | null | undefined;
let current: Owner | null = null;
let lifecycle: Promise<void> = Promise.resolve();
// A switch can detach A before deletion is confirmed. Preserve failed teardown
// as well as in-flight teardown instead of losing it in lifecycle's UI catch.
const accountClosing = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

/**
 * A media pass is allowed to fail without telling the reader which photo, but
 * the reason belongs in the platform log: without it a persistent "some photos
 * could not sync" is untraceable from the device.
 */
function reportMediaFailure(phase: "upload" | "download", error: unknown) {
  logError(`chat media ${phase} failed:`, error instanceof Error ? error.message : String(error));
}

/**
 * A submit leaves on its own lane only while the platform reports a network.
 * Offline, the durable outbox row is already the whole answer: the `online` wake
 * replays it through the ordinary pass, instead of a lane whose only possible
 * outcome is replacing an honest queued send with a failed one.
 */
function canSubmitNow(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function publish(value: MessagingRuntimeSnapshot) {
  snapshot = value;
  for (const listener of listeners) listener();
}

export function subscribeMessagingRuntime(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getMessagingRuntimeSnapshot(): MessagingRuntimeSnapshot { return snapshot; }
/** Non-secret session-lifetime fence; never an Auth token/session identifier. */
export function getMessagingRuntimeGeneration(): number { return generation; }

export function webInstallationId(): string {
  const key = "norfold.messaging.installation.v1";
  const stored = localStorage.getItem(key);
  if (stored !== null) return uuid(stored);
  const id = uuid(crypto.randomUUID());
  localStorage.setItem(key, id);
  if (localStorage.getItem(key) !== id) throw new Error("Chat installation could not be saved");
  return id;
}

function assertOwner(owner: Owner) {
  if (current !== owner || owner.generation !== generation || desiredAccount !== owner.handle.scope.accountId) {
    throw new Error("Messaging account changed");
  }
}

function ownerFor(accountId: string): Owner {
  const owner = current;
  if (!owner || owner.handle.scope.accountId !== uuid(accountId)) throw new Error("Chat is not ready");
  assertOwner(owner);
  return owner;
}

/**
 * Portable history for the encrypted backup owner. Only while this exact
 * account's runtime is live; a switch mid-read rejects instead of returning
 * another account's rows.
 */
export async function exportMessagingSnapshot(accountId: string): Promise<HistorySnapshot> {
  const owner = ownerFor(accountId);
  const value = await owner.handle.history.exportSnapshot();
  assertOwner(owner);
  return value;
}

/**
 * Bytes that still live on this device for a snapshot's attachments. A missing
 * or unreadable row is simply absent: a backup records what it can read and
 * never substitutes a fabricated blob for an evicted one.
 */
export async function exportMessagingMedia(accountId: string,
  snapshot: HistorySnapshot): Promise<Map<string, ArrayBuffer>> {
  const owner = ownerFor(accountId);
  const media = new Map<string, ArrayBuffer>();
  for (const attachment of snapshot.attachments ?? []) {
    try {
      const bytes = await owner.handle.history.readMedia(attachment.id);
      if (bytes && bytes.byteLength === attachment.byteSize) media.set(attachment.id, bytes);
    } catch { /* evicted or corrupt locally: keep the descriptor only */ }
  }
  assertOwner(owner);
  return media;
}

/**
 * Merge a backup snapshot into local history. The shared import applies
 * tombstones, unsends and clears and never creates send work, receipts or state
 * events. Conversation heads still have to be reconciled with the server.
 */
export async function importMessagingSnapshot(accountId: string,
  snapshot: HistorySnapshot, media?: ReadonlyMap<string, ArrayBuffer>): Promise<ImportReport> {
  const owner = ownerFor(accountId);
  const captured = normaliseSnapshot(snapshot);
  const local = new Set((await owner.handle.history.exportSnapshot()).messages.map(message => message.id));
  assertOwner(owner);
  const missing = captured.messages.filter(message => message.body !== null && !local.has(message.id)).length;
  const finish = beginRestoration(owner, "backup", missing);
  try {
    const report = await owner.handle.history.importSnapshot(captured, media);
    assertOwner(owner);
    await reload(owner);
    return report;
  } finally { finish(); }
}

function beginRestoration(owner: Owner, source: "backup" | "history", missing: number): () => void {
  if (missing <= 10) return () => {};
  const token = Symbol(source);
  owner.restorations.set(token, { source, missing });
  const update = () => {
    if (current === owner && owner.generation === generation) {
      publish({ ...snapshot, restoration: owner.restorations.values().next().value ?? null });
    }
  };
  update();
  return () => { owner.restorations.delete(token); update(); };
}

/**
 * Raise or extend the one restore hold a pass can show.
 *
 * Both directions of the same restore are recorded as reasons on one lease: the
 * drain reason while bounded mailbox pages keep arriving, and the gate reason
 * while the open thread's prefix has been announced but not committed. The hold
 * opens with the earlier reason and closes only once no reason is left, so the
 * reader never sees the sheet disappear between the two halves.
 */
function holdRestoration(owner: Owner, reason: "drain" | "gate", missing: number): void {
  if (missing <= 10) return;
  const hold = owner.restoreHold;
  if (hold) {
    hold[reason] = true;
    // The gate this pass was waiting for has arrived, so it owns the hold now;
    // the handover no longer needs to keep it alive on its own.
    if (reason === "gate") hold.pending = false;
    return;
  }
  owner.restoreHold = {
    finish: beginRestoration(owner, "history", missing),
    drain: reason === "drain", gate: reason === "gate", pending: false,
  };
}

/** End the hold only when no reason still needs it. */
function releaseRestorationIfIdle(owner: Owner): void {
  const hold = owner.restoreHold;
  if (!hold || hold.drain || hold.gate || hold.pending) return;
  owner.restoreHold = null;
  hold.finish();
}

/** Drop the hold entirely: a replaced owner or a closed thread cannot wait. */
function releaseRestoration(owner: Owner): void {
  const hold = owner.restoreHold;
  if (!hold) return;
  owner.restoreHold = null;
  hold.finish();
}

/**
 * The open thread's gate released its reason: the prefix commit landed, or the
 * reconcile failed and the sheet must not outlive the read that would have
 * finished it. A gate that arrived for a drain handover is settled here too.
 */
function endRestoreGate(owner: Owner): void {
  const hold = owner.restoreHold;
  if (!hold) return;
  hold.gate = false;
  hold.pending = false;
  releaseRestorationIfIdle(owner);
}

/**
 * The mailbox drain ended, but this pass still owes the open thread's read.
 *
 * The drain reason stops holding the lease and the gate reason takes over
 * without deciding it here. The gate published *before* this pass's read may be
 * the steady-state `ready`; reading it would close the lease only for the read's
 * own `blocking` gate to raise it again inside the same pass. The lease stays up
 * until that read's callbacks settle it: its `blocking` gate takes the reason,
 * its commit calls `endRestoreGate`, and a read that never publishes the gate is
 * answered by the pass tail or the error path.
 */
function handRestoreToGate(owner: Owner): void {
  const hold = owner.restoreHold;
  if (!hold) return;
  hold.drain = false;
  hold.pending = owner.activeThread !== null;
  releaseRestorationIfIdle(owner);
}

/**
 * End the drain reason at a point where this pass's own thread read is already
 * behind us: the shared `finally` (both modes) and the fast pass's tail.
 *
 * No handover is pending here — the full pass handed over mid-pass and its read
 * has since run — so any leftover `pending` is cleared rather than left for a
 * pass that is not coming. The gate reason is then recomputed from the *current*
 * gate: a blocking/checking gate for the open thread still owes its own ready
 * callback, while a `ready`/`error` gate or a closed thread has nothing left to
 * wait for and the hold is released.
 */
function endRestoreDrain(owner: Owner): void {
  const hold = owner.restoreHold;
  if (!hold) return;
  hold.drain = false;
  // The pass tail runs after the read this pass owed, so a handover that no
  // callback claimed is settled here rather than left for a pass that is not
  // coming. The recompute below then sees this pass's own past-the-read gate.
  hold.pending = false;
  const open = owner.activeThread?.conversationId ?? null, gate = current === owner ? snapshot.threadSync : null;
  // A gate for the open thread that is neither committed nor failed is still to
  // come, so the hold waits for it. Anything else means this pass is no longer
  // waiting on one, and a stale reason would keep the sheet up for a gate that
  // was already published or will never arrive.
  hold.gate = open !== null && gate !== null && gate.conversationId === open
    && gate.mode !== "ready" && gate.mode !== "error";
  releaseRestorationIfIdle(owner);
}

/**
 * Materialise the account-wide conversation list and publish it under
 * `revision`.
 *
 * `shouldPublish` is re-evaluated at the publication point, so a caller can
 * refuse a frame whose authority changed during these reads.
 *
 * `skipUnchanged` names the case where this read wrote no row and the frame this
 * pass already published cannot have changed: an identical summary list is not
 * published again, because a revision bump would make every consumer re-read the
 * same rows and would let a second latency mark consume a hint whose row had not
 * changed. `changed` is still reported so a caller can decide whether a paint is
 * newly visible.
 *
 * `revision` is the whole fence: a summary read that started before a newer
 * frame must not publish over it, exactly as the frame-first publication
 * refuses to. `frame` records that this revision is already published, so the
 * rows are visible and only the list follows them.
 */
async function materialiseSummaries(owner: Owner, revision: number, shouldPublish: () => boolean,
  skipUnchanged: boolean, frame: boolean): Promise<{ superseded: boolean; changed: boolean }> {
  const conversations = await owner.handle.history.listConversations();
  assertOwner(owner);
  // Refresh previously opened threads before publishing the revision, avoiding
  // blank/stale frames on navigation. The cache never holds live authority.
  await Promise.all([...owner.threadCache.keys()].map(id => readMessagingThreadState(owner.handle.scope.accountId, id)));
  assertOwner(owner);
  if (revision !== owner.historyRevision || !shouldPublish()) return { superseded: true, changed: frame };
  const changed = !snapshot.localReady || JSON.stringify(conversations) !== JSON.stringify(snapshot.conversations);
  // The read wrote nothing and the set is already published: an identical frame
  // would only move the revision. A frame-first read has likewise invalidated its
  // consumers, so an identical summary list needs no second frame. Every other
  // read publishes even when the list is identical: a row that was imported or
  // republished is re-read on the new revision, and that is the point of it.
  if (skipUnchanged && !changed) return { superseded: false, changed: false };
  if (changed || !frame) publish({ ...snapshot, localReady: true, conversations, revision: snapshot.revision + 1 });
  return { superseded: false, changed: changed || frame };
}

/**
 * Run the summary materialisation after a receive published its frame, or park
 * it behind the one still running.
 *
 * The frame carries rows that are already durable, so the lane does not have to
 * hold for a scan of every conversation in the account: the next coalesced hint
 * starts its own read and paints its own frame while this list is still being
 * built. Exactly one runs at a time, and a newer turn replaces whatever is
 * parked instead of appending to it — each run re-reads the whole account under
 * the revision current when it retires, so a burst of any length leaves at most
 * one superseded run plus the newest, never a queue.
 */
function handOffSummaries(owner: Owner, run: () => Promise<void>): Promise<void> {
  if (owner.summaryWork !== null) { owner.pendingSummary = run; return owner.summaryWork; }
  return startSummaries(owner, run);
}

/** Start one materialisation and retire the parked one when it ends. */
function startSummaries(owner: Owner, run: () => Promise<void>): Promise<void> {
  // Never rejects: the lane's caller must not inherit this read's failure, and a
  // rejection nothing observes would be an unhandled one.
  const work = run().catch(() => undefined).then(() => {
    const next = owner.pendingSummary;
    owner.pendingSummary = null;
    owner.summaryWork = next === null ? null : startSummaries(owner, next);
  });
  owner.summaryWork = work;
  return work;
}

/**
 * The one summary read a receive hands off. `revision` is the same fence the
 * on-lane read uses, so a scan that started before a newer frame publishes
 * nothing. A failure is the evidence a failed on-lane read is — the pass that
 * follows owns the retry — so it asks for the authoritative full pass, which is
 * what throwing out of `reload` did while this read was still on the lane.
 */
function summariesOffLane(owner: Owner, revision: number, shouldPublish: () => boolean,
  skipUnchanged: boolean, frame: boolean): () => Promise<void> {
  return async () => {
    // A newer turn already published its own frame: this scan could only produce
    // a publication the fence refuses.
    if (revision !== owner.historyRevision) return;
    try {
      await materialiseSummaries(owner, revision, shouldPublish, skipUnchanged, frame);
    } catch {
      if (current === owner && owner.generation === generation) {
        owner.pendingRefresh = mergeRefresh(owner.pendingRefresh, ticketFor("full"));
      }
    }
  };
}

/**
 * Publish this read's frame, then its account-wide conversation list.
 *
 * `publishFrameFirst` names the read that wrote rows: that frame is visible
 * without the conversation list, so its revision is published before the
 * account-wide scan and the list follows as a later frame. `changed` still
 * reports whether a paint is newly visible.
 *
 * `offLane` names the receive: the frame it just published is the whole of what
 * the reader was waiting for, so the list is handed to the owner's detached slot
 * and returned as `settled` instead of holding the lane. Every other caller
 * still awaits the list here, because `changed` is what it reports.
 */
async function reload(owner: Owner, shouldPublish: () => boolean = () => true, skipUnchanged = false,
  publishFrameFirst = false, offLane = false):
  Promise<{ superseded: boolean; changed: boolean; settled?: Promise<void> }> {
  const revision = ++owner.historyRevision;
  assertOwner(owner);
  // The rows are already durable and a revision is all a consumer needs to
  // re-read the thread, so publish that frame now. The summary read below scans
  // every conversation with bodies; the row a hint named must not wait on it.
  let frame = false;
  if (publishFrameFirst) {
    if (revision !== owner.historyRevision || !shouldPublish()) return { superseded: true, changed: false };
    // Only the revision moves: `localReady` still means "the conversation list
    // has been read", so the first inbound row must not make an unread list look
    // like an empty one.
    publish({ ...snapshot, revision: snapshot.revision + 1 });
    frame = true;
  }
  if (offLane) {
    // This read wrote rows and their frame is published, so the lane is free:
    // the list follows under the same revision fence instead of holding the next
    // coalesced hint behind it.
    return { superseded: false, changed: frame,
      settled: handOffSummaries(owner, summariesOffLane(owner, revision, shouldPublish, skipUnchanged, frame)) };
  }
  return materialiseSummaries(owner, revision, shouldPublish, skipUnchanged, frame);
}

/**
 * Revoke live receipt/relationship authority. `authorityVersion` always moves,
 * so a pass already in flight can never republish what this invalidation
 * revoked.
 *
 * Presentation is a separate question. An ordinary focus/visibility/online
 * refresh keeps the last accepted display snapshot, so dependent rows and
 * labels do not unmount for the length of a network pass. It also keeps the
 * live rows themselves, as a fresh copy: the identity change still fences any
 * read or receipt that was captured before the pass, while the conversation's
 * own actions stay usable instead of greying out until the whole pass returns.
 * Every other invalidation — pin/relationship/clear/preference work, offline
 * and error — drops both immediately, because those are exactly the moments a
 * stale affordance would offer an action the account may no longer perform. A
 * mute toggle is the exception: it is an in-place preference, so it keeps both
 * like a refresh and only its own switch waits for the server. A pass that was
 * already queued cannot bring them back: publication carries whatever is
 * published at that moment, never the caller's captured view.
 */
function invalidateAuthority(owner: Owner, options?: { keepDisplay?: boolean; keepLive?: boolean }) {
  owner.authorityVersion++;
  if (current === owner) {
    owner.threadGateVersion++;
    publish({ ...snapshot,
      currentProjections: options?.keepLive && snapshot.currentProjections
        ? { ...snapshot.currentProjections } : null,
      ...(options?.keepDisplay ? {} : { displayProjections: null }),
      threadSync: owner.activeThread ? { ...owner.activeThread, mode: "checking", missing: null } : null });
  }
}

/** Publish one thread gate and record that this is the newest result. A pass
 * that started before this gate may not overwrite it with its own failure. */
function publishThreadGate(owner: Owner, gate: MessagingThreadSync | null) {
  owner.threadGateVersion++;
  // A failed reconcile ends the restore its gate announced: the sheet must not
  // outlive the read that would have finished it. The retry publishes its own
  // gate, which raises a fresh hold.
  if (gate !== null && gate.mode === "error") endRestoreGate(owner);
  if (current === owner) publish({ ...snapshot, threadSync: gate });
}

/**
 * True when this pass's flush will meet the open thread before any SEND: the
 * thread already holds a settled gate and a claimable row is queued for it.
 * Flush reconciles that conversation itself, so repeating the state/HEAD read
 * here would only re-publish the gate the reader already has. With no settled
 * gate or no dispatchable row, keep the read-path reconcile.
 */
async function flushMeetsActiveThread(owner: Owner): Promise<boolean> {
  const thread = owner.activeThread, gate = snapshot.threadSync;
  if (!thread || !gate || gate.conversationId !== thread.conversationId || gate.mode !== "ready") return false;
  const now = Date.now();
  for (const row of await owner.handle.history.listOutbox()) {
    if (row.parked || row.accepted || row.status === "NEEDS_REVIEW") continue;
    if (row.status === "FAILED" && (row.nextAttemptAt ?? 0) > now) continue;
    if (row.status === "SENDING" && (row.leaseUntil ?? Infinity) > now) continue;
    const message = await owner.handle.history.getMessage(row.messageId);
    if (!message || message.server || !message.messageType) continue;
    if (message.conversationId === thread.conversationId) return true;
  }
  return false;
}

/**
 * Reconcile the watched thread and report whether it published a history frame.
 *
 * The same single-flight read a hint uses. A read that was fenced for an older
 * lease or authority (or that waited behind another conversation) is not
 * coverage of this thread: retry once for the current lease, and if a read is
 * still running hand the lease to the drain so the pass is not blocked behind
 * an unrelated thread and the gate is never left missing.
 */
async function reconcileActiveThread(owner: Owner): Promise<boolean> {
  const thread = owner.activeThread;
  if (!thread) return false;
  let published = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const live = () => current === owner && owner.generation === generation && owner.activeThread === thread;
    if (!live()) return published;
    const result = await receiveThread(owner, thread.conversationId);
    if (!live()) return published;
    const sameAttempt = result.request.conversationId === thread.conversationId
      && result.request.lease === thread
      && result.request.generation === generation
      && result.request.authorityVersion === owner.authorityVersion;
    if (result.published) published = true;
    if (result.failed && sameAttempt) {
      publishThreadGate(owner, { ...thread, mode: "error", missing: null });
      return published;
    }
    if (result.gated && sameAttempt) return published;
    // The read was fenced for an older lease or authority. A still-running read
    // cannot cover this lease, so keep the need without serializing the pass. A
    // hint parked there is already a need for this conversation and keeps its
    // direct lane; this only arms the ordinary reconcile when nothing is parked.
    if (owner.receiving) {
      if (owner.leaseReceive === null) owner.leaseReceive = captureReceive(owner, thread.conversationId, false);
      return published;
    }
  }
  return published;
}

/**
 * Ask the optional peer layer for the open thread again once the server has
 * named bodies this device's mailbox did not carry. A same-account sender's
 * other installation never receives its own message in that mailbox, so only a
 * peer holding the body can fill the position. Nothing is applied ahead of
 * canonical order: the peer import itself waits for `session.syncState()`.
 *
 * A missing record can outlive every attempt to fill it — a burst from this
 * account's other installation is never in this device's mailbox — so "there is
 * still a missing body" is not new information. Re-asking on that unchanged
 * condition restarted the peer exchange from every pass for as long as the tab
 * stayed open. A look is therefore bought by new evidence only: the missing set
 * changed (its size or newest position), or the conversation head advanced.
 * `peers.repair` keeps its own per-conversation floor on top of that, so even a
 * burst that keeps producing evidence cannot look more than once per window.
 *
 * Reports whether this pass engaged the peer layer for the open thread: an
 * engaged look means an import this pass cannot see can land behind whatever
 * summary read already painted its rows, so the caller cannot treat that read as
 * settled. Nothing to repair reports false and costs nothing.
 */
async function repairMissingPeerContent(owner: Owner): Promise<boolean> {
  const peers = owner.peers, thread = owner.activeThread;
  if (!peers || !thread) return false;
  const conversationId = thread.conversationId;
  // A missing-body record is only a reason to ask the peer layer; a local read
  // failure must not turn a working pass into an outage, so it simply skips.
  const [missing, head] = await Promise.all([
    owner.handle.history.listConversationUnavailable(conversationId).catch(() => []),
    owner.handle.history.getConversationCheckpoint(conversationId).catch(() => null),
  ]);
  assertOwner(owner);
  if (!missing.length) {
    // Absent is its own evidence: a later record is a change even when it lands
    // on the same positions as one this device already saw.
    owner.repairEvidence.delete(conversationId);
    return false;
  }
  let newest = 0;
  for (const record of missing) if (record.position > newest) newest = record.position;
  // The checkpoint counters travel too: a position-only advance (the same
  // missing rows but a newer published prefix) is new evidence even when the
  // namespace and revision have not moved. Without it a look could never be
  // bought again until the head revision changed.
  const evidence = `${missing.length}:${newest}:${head
    ? `${head.streamId}:${head.revision}:${head.position}:${head.messageHead}:${head.stateHead}`
    : "-"}`;
  if (owner.repairEvidence.get(conversationId) === evidence) return true;
  // Only a look the peer layer actually admitted is remembered: a request the
  // floor refuses leaves this evidence unclaimed, so the next pass can still
  // buy the look once the window opens. An owner that retains an inactive or
  // capacity-blocked request still honors it, so recording it is not a drop.
  // Keyed by conversation so two threads with missing bodies cannot evict each
  // other's gate and re-buy their looks.
  if (peers.repair(conversationId)) owner.repairEvidence.set(conversationId, evidence);
  return true;
}

/**
 * The one receive operation for a conversation, shared by the hint lane and the
 * ordinary pass.
 *
 * A hint is the first evidence of the row it names, but the pass that is already
 * running may be parked in acknowledgement settlement, outbox flush, mailbox
 * sync, media work or its reload — none of which concerns this thread. This
 * operation does exactly what the pass's targeted branch does for one
 * conversation: reconcile it durably, publish the rows, and publish the ready
 * gate that covers them under the thread and authority it captured. It does
 * nothing else: no send, no flush, no media, no projection scan, no timer.
 *
 * The operation is single-flight per owner. The ordinary pass calls the same
 * function, so it joins a read a hint already started instead of reconciling the
 * same conversation twice. A hint for another thread replaces one pending
 * ticket; it never starts a concurrent read and never appends to a list.
 *
 * A read a hint started is the only one that asks the server for the head and
 * the next page in the same exchange: the wake named this conversation, and the
 * checkpoint names the position this installation applied. A read the ordinary
 * pass starts, and every send, keeps the two-exchange reconcile.
 */
async function receiveOnce(owner: Owner, request: ReceiveRequest): Promise<ReceiveResult> {
  const { conversationId, lease: thread } = request;
  // Captured before the first await. A receive that started on one watched
  // thread must never publish a gate after the reader moved on, and a replaced
  // owner or a revoked authority must not publish at all. The request carries
  // this coverage back to the caller so a joiner can tell it was fenced.
  // Deliberately not conditioned on the projections: a pass that starts while the
  // last frame said "offline" still reconciles this conversation, and its rows are
  // as durable as any other. The account scope is enforced by the read itself.
  const live = () => current === owner && owner.generation === request.generation
    && owner.authorityVersion === request.authorityVersion
    && (thread === null || owner.activeThread === thread);
  let acks: (() => Promise<void>) | undefined;
  // Set when this read wrote rows, i.e. when it moved the applied position.
  // Those rows are the frame's content but not the conversation-summary list
  // `reload` compares, so a publish that waits for that list never carries
  // them. A gate that is merely not `ready` is not enough: an authority or
  // revision move with nothing new enters the prefix, writes no row and commits
  // the same position, and publishing there would bump the revision for an
  // identical frame and credit a paint the thread never got.
  let applied = false;
  try {
    // Account state is reused when this pass already established it (the whole
    // submit/flush turn holds one), and the account replay inside
    // `reconcileConversation` remains the recovery path when it has not. The
    // conversation's own erasure/block/end state entries travel in its prefix,
    // so no authoritative change is skipped either way.
    const reconciled = await owner.session.reconcileConversation(conversationId, (gate) => {
      // A gate speaks only for the thread it is about. `live()` already requires
      // this read's lease to be the open one, and the explicit conversation check
      // keeps that true if this callback ever runs for a thread the reader left:
      // a restore announced for one conversation must never hold another.
      if (!live() || !thread || conversationId !== owner.activeThread?.conversationId) return;
      if (gate.mode === "blocking" && (gate.missing ?? 0) > 10) holdRestoration(owner, "gate", gate.missing ?? 0);
      // The ready callback is the checkpoint commit that finishes the replay, so
      // it closes the hold before the frame that carries the rows is published.
      else if (gate.mode === "ready" && gate.missing === 0) endRestoreGate(owner);
      if (gate.mode !== "ready") publishThreadGate(owner, {
        conversationId, mode: gate.mode, missing: gate.missing,
        ...(gate.mode === "blocking" ? { reason: gate.reason } : {}),
      });
    }, true, undefined, true, request.direct);
    acks = reconciled.settleAcks;
    applied = reconciled.applied;
    if (!live()) return receiveResult(request);
    // A publish, not just a durable apply, is the gate's precondition: reload
    // refuses when a newer revision or a changed authority superseded it. A read
    // that wrote no row leaves an unchanged frame unpublished — the gate below
    // already covers it, and a second identical publication would make every
    // consumer re-read. A read that wrote rows publishes its frame before the
    // account-wide summary read and then hands that read off: the screen
    // re-reads the thread on the new revision, and holding the lane for the scan
    // is what made a hinted row wait behind every conversation in the account.
    const outcome = await reload(owner, live, !applied, applied, applied);
    if (outcome.superseded || !live()) return receiveResult(request);
    // Only a newly visible result counts as the hint's paint. The paint is the
    // frame, not the list: the row is on screen when this revision publishes, so
    // the mark must not wait on the handed-off scan or depend on another turn's
    // gate — that is the latency this lane exists to measure.
    if (outcome.changed || applied) markConversationPainted(conversationId);
    // The ready gate still follows the summary read: `appliedRevision` names the
    // revision whose rows and list have landed, which is what consumers unblock
    // on. The fence is captured here, synchronously at the frame, because a gate
    // published between now and the scan's end means a newer turn already
    // described this thread.
    const gateVersion = owner.threadGateVersion;
    const settle = () => {
      if (!live()) return;
      // A gate published after this one means a newer turn already described this
      // thread. This read's `ready` would overwrite it — including a `soft` or
      // `error` gate the reader must still see — so it publishes nothing. `live()`
      // cannot fence this: it compares the lease object, which does not move for
      // another turn's gate.
      if (owner.threadGateVersion !== gateVersion) return;
      if (thread) publishThreadGate(owner, {
        conversationId, mode: "ready", missing: 0, appliedRevision: snapshot.revision,
      });
    };
    if (outcome.settled !== undefined) {
      // The list this read still owes lands as its own later frame, so the gate
      // names the revision that frame publishes and follows it here instead of
      // on the lane. `gated` reports the read's coverage, not that the gate has
      // already been published: a pass that must not act before the list exists
      // awaits `settled`.
      void outcome.settled.then(() => { settle(); }).catch(() => undefined);
    } else settle();
    return receiveResult(request, { gated: thread !== null, published: outcome.changed || applied,
      settled: outcome.settled });
  } catch {
    // A read this operation could not complete is not its claim to report: the
    // ordinary pass still owns the gate, the error and the retry schedule.
    return receiveResult(request, { failed: true });
  } finally {
    // The rows are durable; their receipt is not this lane's to wait on.
    if (acks) owner.deferredAcks.push(acks);
  }
}

/**
 * Settle receipts a receive committed but did not wait for. One attempt each,
 * no timer, no retry: a lost receipt is redelivered by the next state sync.
 */
async function drainDeferredAcks(owner: Owner): Promise<void> {
  if (!owner.deferredAcks.length) return;
  const pending = owner.deferredAcks.splice(0);
  for (const settle of pending) {
    try { await settle(); } catch { /* redelivered by the next state sync */ }
  }
}

/** Capture the lease, authority and hint generation a read would cover now. */
function captureReceive(owner: Owner, conversationId: string, fresh: boolean): ReceiveRequest {
  return {
    conversationId,
    lease: owner.activeThread?.conversationId === conversationId ? owner.activeThread : null,
    authorityVersion: owner.authorityVersion,
    generation,
    // Only a hint advances the generation. A pass asks for no particular
    // generation, so it joins any read that covers its lease and authority; a
    // hint that lands after that read must not be mistaken for coverage of its
    // own newer head.
    seq: fresh ? ++owner.receiveSeq : 0,
    direct: fresh,
  };
}

/** True when `read` was authorized under exactly this request's coverage. */
function coversReceive(read: ReceiveRequest, request: ReceiveRequest): boolean {
  return read.conversationId === request.conversationId
    && read.generation === request.generation
    && read.authorityVersion === request.authorityVersion
    && read.lease === request.lease
    && read.seq >= request.seq;
}

/**
 * Start or join the receive for one conversation, or retain the need it names.
 *
 * At most one read runs per owner. A request the running read truly covers joins
 * that promise. A fresh hint that arrives after the running read captured HEAD
 * is not covered by it, even for the same conversation, so the request is kept
 * for one follow-up. The watched lease is tracked separately from the
 * newest-hint slot: a hint for another conversation may replace the newest
 * pending ticket, but it can never shed the thread the reader is on.
 *
 * A request the running read cannot cover resolves only when a read that does
 * cover it settles. Returning the running read's promise instead (as this did)
 * made the hint look answered the moment an older read finished, so the pass
 * that awaited it could retire — and publish — ahead of the row it named, and
 * the follow-up was left to a later pass.
 */
function receiveThread(owner: Owner, conversationId: string, fresh = false): Promise<ReceiveResult> {
  const request = captureReceive(owner, conversationId, fresh);
  const running = owner.receiving;
  if (!running) return startReceive(owner, request);
  if (coversReceive(running.request, request)) return running.promise;
  // Not covered by the running read. Answering with that read's promise would
  // report the hint as serviced the moment an older read finished, and the
  // caller would retire and publish ahead of the row the hint named.
  const covered = new Promise<ReceiveResult>((resolve) => owner.receiveWaiters.push({ request, resolve }));
  if (request.lease !== null && request.lease === owner.activeThread) {
    // A direct hint already parked for this thread is the newer need and keeps
    // its lane: an ordinary pass capture only takes an empty slot or one that
    // is itself ordinary.
    const parked = owner.leaseReceive;
    if (parked === null || request.direct || !parked.direct) owner.leaseReceive = request;
  } else {
    // One newest-wins ticket for the thread that is not open. A newer hint for
    // a different conversation supersedes this one by design, so the request it
    // displaces is answered as unserviced instead of waiting forever.
    const displaced = owner.pendingReceive;
    owner.pendingReceive = request;
    if (displaced && displaced.conversationId !== conversationId) dropReceiveWaiter(owner, displaced);
  }
  return covered;
}

/** Answer one parked request as unserviced, because a newer one replaced it. */
function dropReceiveWaiter(owner: Owner, request: ReceiveRequest): void {
  const index = owner.receiveWaiters.findIndex((waiter) => waiter.request === request);
  if (index < 0) return;
  const [waiter] = owner.receiveWaiters.splice(index, 1);
  // Deliberately not `failed`: a displaced request is not a failed read, and
  // reporting a failure would make the caller publish an error gate over a
  // thread that is fine. A neutral result means "not coverage of your request",
  // which is exactly true.
  waiter!.resolve(receiveResult(request));
}

/**
 * Answer every parked request the given read settles.
 *
 * Coverage is judged on what the read was authorized to publish — the same
 * conversation, the same session generation, at least the authority the request
 * captured, and a read no older than the request — not on byte-identical lease
 * identity. A hint's paint is its conversation's rows; the lease the *read* was
 * made under travels back in `result.request`, so the caller still decides for
 * itself whether a replaced lease invalidates its gate. Comparing leases here
 * instead left a request parked forever once the reader opened the thread
 * between the park and the follow-up read.
 */
function settleReceiveWaiters(owner: Owner, read: ReceiveRequest, result: ReceiveResult): void {
  for (let index = owner.receiveWaiters.length - 1; index >= 0; index--) {
    const waiter = owner.receiveWaiters[index]!;
    if (waiter.request.conversationId !== read.conversationId
      || waiter.request.generation !== read.generation
      || waiter.request.authorityVersion > read.authorityVersion
      || waiter.request.seq > read.seq) continue;
    owner.receiveWaiters.splice(index, 1);
    waiter.resolve(result);
  }
}

/**
 * Retire every request still parked on this owner.
 *
 * A parked request is answered only by a read that covers it, and a retired
 * owner starts no more reads: its drain refuses at the ownership guard. Without
 * this the awaiters that parked — the pass's thread reconcile and its targeted
 * read — would never complete, and their closures would keep the store
 * reachable. Neutral, not failed: the owner is gone, so there is no thread left
 * to report an error on.
 */
function abandonReceiveWaiters(owner: Owner): void {
  owner.leaseReceive = null;
  owner.pendingReceive = null;
  for (const waiter of owner.receiveWaiters.splice(0)) waiter.resolve(receiveResult(waiter.request));
}

function startReceive(owner: Owner, request: ReceiveRequest): Promise<ReceiveResult> {
  // This read is about to cover the current lease, so an earlier armed lease
  // need is satisfied by it; any newer request will arm again on its own.
  if (owner.leaseReceive !== null && coversReceive(request, owner.leaseReceive)) owner.leaseReceive = null;
  const op: ReceiveOperation = { request, promise: Promise.resolve(receiveResult(request)) };
  owner.receiving = op;
  const run = receiveOnce(owner, request);
  op.promise = run;
  void run.then((result) => settleReceive(owner, op, result),
    () => settleReceive(owner, op, receiveResult(request, { failed: true })));
  return run;
}

function settleReceive(owner: Owner, op: ReceiveOperation, result: ReceiveResult): void {
  if (owner.receiving !== op) return;
  owner.receiving = null;
  settleReceiveWaiters(owner, result.request, result);
  if (current === owner && owner.generation === generation
    // Never overwrite the need a hint parked while this read was running: that
    // request carries the direct lane and the waiter the hint's caller holds.
    && owner.leaseReceive === null
    && op.request.lease !== null && !result.gated && !result.failed) {
    // A read that was skipped (a replaced lease, a revoked authority, or a
    // superseding reload) did not leave the thread that is open now with a
    // gate. Retain that need rather than stranding it; the drain reads it as
    // the current lease, so a thread the reader reopened is never gated by a
    // read that was fenced for its predecessor.
    const thread = owner.activeThread;
    if (thread !== null && thread.conversationId === op.request.conversationId) {
      owner.leaseReceive = captureReceive(owner, op.request.conversationId, false);
    }
  }
  drainReceive(owner);
}

/** Drain the current lease first, then one newest-hint follow-up. */
function drainReceive(owner: Owner): void {
  if (owner.receiving) return;
  if (current !== owner || owner.generation !== generation) return;
  const lease = owner.leaseReceive;
  if (lease !== null) {
    const thread = owner.activeThread;
    if (thread !== null && lease.lease === thread) {
      // The retained request keeps the lane it arrived on: starting it through
      // `receiveThread` re-captures the lease and clears this slot only when the
      // new read truly covers it.
      void receiveThread(owner, lease.conversationId, lease.direct);
      return;
    }
    // The reader left that thread: the open one is not what this need named.
    owner.leaseReceive = null;
    dropReceiveWaiter(owner, lease);
  }
  const next = owner.pendingReceive;
  if (next !== null) {
    owner.pendingReceive = null;
    if (conversationTarget(owner, next.conversationId)) {
      // A retained hint is still a hint: the conversation it named is the one
      // the wake was about, so its own read may ask for the head and the page
      // together. The lease re-cover above is not a hint and keeps the ordinary
      // reconcile.
      void receiveThread(owner, next.conversationId, next.direct);
      return;
    }
    dropReceiveWaiter(owner, next);
  }
  // A pass that is still running settles what this read committed; otherwise the
  // lane does it once on its way out. Neither is a retry schedule.
  if (!owner.refreshing) void drainDeferredAcks(owner);
}

/**
 * The longest a pass waits for a hint it retained before publishing anyway.
 *
 * The lane's own read is what paints; this wait only stops the pass from
 * retiring ahead of a row it already knows about. A stalled exchange must not
 * hold the pass's frame, so the wait is bounded and the lane keeps running.
 */
const RETAINED_RECEIVE_GRACE_MS = 1_500;

/**
 * Service the hint this pass retained, before it publishes.
 *
 * A hint that lands mid-pass arms `leaseReceive`/`pendingReceive` and is drained
 * by the read that settles. Waiting for that need to clear — starting it when
 * nothing is running — makes the pass's terminal frame cover the hint instead of
 * leaving the row to a second pass that only starts after this one retires.
 * Returns true when a read it waited for published a frame, so the terminal
 * reload can skip an identical one.
 */
async function waitForRetainedReceive(owner: Owner): Promise<boolean> {
  const deadline = Date.now() + RETAINED_RECEIVE_GRACE_MS;
  let published = false;
  for (;;) {
    // A waiter is the request's own claim that its row is not painted yet: the
    // slot a drain consumed clears as soon as its read starts, so the waiters
    // (not the slots) are what say whether a hint is still outstanding.
    if (owner.leaseReceive === null && owner.pendingReceive === null && owner.receiveWaiters.length === 0) return published;
    if (current !== owner || owner.generation !== generation || Date.now() >= deadline) return published;
    if (!owner.receiving) {
      drainReceive(owner);
      // Nothing is running and nothing can be started: the rest is not this
      // pass's to service, and spinning against the deadline helps no one.
      if (!owner.receiving) return published;
    }
    const running = owner.receiving;
    if (!running) return published;
    const settled = await Promise.race([
      running.promise.then((result) => result, () => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.max(1, deadline - Date.now()))),
    ]);
    if (settled?.published) published = true;
  }
}

/** One active transcript lease; closing/switching cannot publish a late old gate.
 * Network work stays in the ordinary serialized refresh owner, never a UI lane. */
export function watchMessagingThread(accountId: string, conversationId: string): () => void {
  const owner = ownerFor(accountId), thread = { conversationId: uuid(conversationId) };
  // The previous thread's gate can never commit now, so its reason is dropped;
  // an account-wide drain is not the thread's and stays.
  endRestoreGate(owner);
  owner.activeThread = thread;
  publishThreadGate(owner, { ...thread, mode: "checking", missing: null });
  void requestRefresh(owner, "full");
  return () => {
    if (owner.activeThread !== thread) return;
    owner.activeThread = null;
    endRestoreGate(owner);
    if (current === owner) publish({ ...snapshot, threadSync: null });
  };
}

function rememberClose(accountId: string, work: Promise<void>): Promise<void> {
  accountClosing.set(accountId, work);
  void work.then(() => {
    if (accountClosing.get(accountId) === work) accountClosing.delete(accountId);
  }, () => undefined);
  return work;
}

function closePlatformHandle(handle: PlatformMessagingHandle): Promise<void> {
  return rememberClose(handle.scope.accountId, handle.close());
}

function closeOwner(owner: Owner): Promise<void> {
  // Nothing will read for this owner again, so every parked request is answered
  // here instead of waiting for a follow-up that its drain will refuse. A parked
  // summary would only scan a closed handle.
  abandonReceiveWaiters(owner);
  releaseRestoration(owner);
  owner.pendingSummary = null;
  owner.peers?.close();
  if (owner.retryTimer !== null) clearTimeout(owner.retryTimer);
  owner.retryTimer = null;
  owner.detach();
  // Session abort and history invalidation are synchronous. Platform close owns
  // releasing the one-account lease after the same durable teardown settles.
  return rememberClose(owner.handle.scope.accountId,
    Promise.all([owner.session.close(), owner.handle.close()]).then(() => undefined));
}

/**
 * Signals never carry message or receipt truth; they only choose which
 * authorized read to run. A hint may name the conversation it concerns, which
 * lets the fast pass stay scoped to that conversation instead of re-reading the
 * whole projection set. An id that is absent, unknown or belongs to another
 * account changes nothing: the ordinary account-wide fast pass runs.
 */
function attachResume(owner: Owner): () => void {
  if (typeof window === "undefined") return () => undefined;
  const resume = () => { owner.peers?.resume();void requestRefresh(owner, "full"); };
  const visible = () => { if (document.visibilityState === "visible") resume(); };
  const offline = () => {
    if (current === owner) {
      invalidateAuthority(owner);
      publish({ ...snapshot, status: "offline", currentProjections: null, error: null });
    }
  };
  const unsubscribeChat = onRealtime("chat:invalidate", (payload) => {
    if (current !== owner || owner.generation !== generation || payload.accountId !== owner.handle.scope.accountId) return;
    // The payload is a content-free hint, never a message or receipt, and its
    // message id is never read: there is no per-message read to scope. The fast
    // path settles the new message and the sender's own echo; unrelated
    // projections and media work stay with the full pass. When the server names
    // a conversation this account already knows, settle only that one.
    const hinted = typeof payload.conversationId === "string" ? payload.conversationId : undefined;
    markHintReceived(hinted);
    const target = conversationTarget(owner, hinted);
    // One stamp from the routing decision: a known conversation is acted on
    // directly, anything else falls through to the account-wide pass. A
    // dispatch with no arrival of its own (the synthetic catch-up) leaves a
    // mismatched earlier entry alone; push never reaches this handler.
    markHintRoute(target !== undefined ? "direct" : "wide", hinted);
    // A hint does not wait for the running pass to finish its outbox, mailbox,
    // media and reload work: that pass may be parked anywhere. The hint-started
    // receive paints the named thread now, whether or not a pass is running,
    // and the pass that follows joins it rather than repeating it. Only this
    // read asks the server for the head and the page together; the pass's own
    // targeted branch, and every send, keeps the ordinary reconcile.
    if (target !== undefined) void receiveThread(owner, target, true);
    void requestRefresh(owner, "fast", target);
  });
  window.addEventListener("online", resume);
  window.addEventListener("focus", resume);
  window.addEventListener("offline", offline);
  document.addEventListener("visibilitychange", visible);
  return () => {
    unsubscribeChat();
    window.removeEventListener("online", resume);
    window.removeEventListener("focus", resume);
    window.removeEventListener("offline", offline);
    document.removeEventListener("visibilitychange", visible);
  };
}

function retryRefresh(owner: Owner) {
  if (owner.retryTimer !== null || current !== owner || owner.generation !== generation) return;
  const delay = Math.min(30_000, 3_000 * 2 ** Math.min(owner.retryAttempts++, 4));
  owner.retryTimer = setTimeout(() => {
    owner.retryTimer = null;
    if (current === owner && owner.generation === generation && document.visibilityState === "visible") void requestRefresh(owner, "full");
  }, delay);
}

/**
 * One submit's place in that schedule.
 *
 * A send the submit lane could not claim, could not attempt, or could not put on
 * the wire is still durably queued. The pass that follows the submit is the
 * first retry, but a pass can be superseded, can already have drained its
 * outbox, or can be waiting on a stalled request, so the durable row is re-read
 * here and the existing bounded retry is asked for while it is still waiting.
 * Nothing here invents a second timer, and a row that settled, parked or
 * quarantined needs no wake at all.
 */
function retryQueuedSubmit(owner: Owner, messageId: string): void {
  if (current !== owner || owner.generation !== generation) return;
  void owner.handle.history.listOutbox().then((rows) => {
    if (current !== owner || owner.generation !== generation) return;
    if (rows.some((row) => row.messageId === messageId && !row.accepted && !row.parked
      && row.status !== "NEEDS_REVIEW")) retryRefresh(owner);
  }, () => undefined);
}

/**
 * The longest this caller waits for the submit lane.
 *
 * The lane bounds its own send exchange; this is the backstop for a lane that
 * cannot even reach that bound — a claim or a turn still held while the person
 * waits. Either way the row is durable, so the caller continues exactly as the
 * `"queued"` outcome does: reload, run the pass, and leave the retry armed.
 */
const SUBMIT_LANE_GRACE_MS = 2_000;
function settleLane<T>(lane: Promise<T>, fallback: T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(fallback), MESSAGING_SEND_DEADLINE_MS + SUBMIT_LANE_GRACE_MS);
    lane.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function requestRefresh(owner: Owner, mode: RefreshMode, conversationId?: string): Promise<void> {
  if (owner.retryTimer !== null) clearTimeout(owner.retryTimer);
  owner.retryTimer = null;
  // Full is the only mode that may drop live receipt authority; it refetches it.
  // A routine pass keeps the last accepted rows and display, as a new identity,
  // so the conversation's actions stay usable while the read is in flight. Only
  // an explicit mutation, offline or an account change revokes them outright.
  if (mode === "full") invalidateAuthority(owner, { keepDisplay: true, keepLive: true });
  if (owner.refreshing) {
    // A send/wake can arrive after the running flush already exhausted its
    // outbox. Coalesce one follow-up instead of dropping that invalidation, and
    // never let a fast hint downgrade a queued full pass.
    owner.pendingRefresh = mergeRefresh(owner.pendingRefresh, ticketFor(mode, conversationId));
    return owner.refreshing;
  }
  const run = mode === "full" || !owner.started ? "full" : "fast";
  // The hint is already validated by the caller; re-check here because a queued
  // ticket can outlive the projections it was captured against.
  const target = run === "fast" ? conversationTarget(owner, conversationId) : undefined;
  // A hint that this pass consumes is "painted" once the pass publishes; a pass
  // that fails or is superseded leaves the sample unmeasured (latency.ts drops
  // it) instead of reporting a duration that never reached the reader.
  const work = async () => {
    const onRestore = (missing: number) => holdRestoration(owner, "drain", missing);
    // Set when a bounded mailbox re-arm means the drain is still in progress:
    // the hold then spans the follow-up pass instead of closing in `finally`
    // and re-opening on the next page.
    let drainContinues = false;
    const authorityVersion = owner.authorityVersion;
    // A gate published after this point belongs to a newer attempt than this
    // pass. The catch below must not turn that result into this pass's failure.
    const gateAtStart = owner.threadGateVersion;
    // Set once this pass (or a receive it joined) has already published the
    // current conversation set, so the terminal reload can skip an identical
    // frame instead of bumping the revision for no visible change.
    let historyPublished = false;
    try {
      assertOwner(owner);
      // The pass never blanks the rows itself: `requestRefresh` has already
      // moved the authority identity, and a mutation, offline or an account
      // change has already revoked the snapshot outright. A routine full pass
      // therefore keeps the last accepted rows usable while it reads, instead
      // of greying out every conversation action until the pass returns.
      // Peer content is asked for only once the pass knows something is
      // missing. Looking on every wake cost a PENDING/DISCOVER round trip in
      // front of the paint even when this mailbox already carried the body
      // (the ordinary different-account delivery), so the earlier unconditional
      // look moved to `repairMissingPeerContent` after the reconcile has named
      // the exact missing positions.
      // Projections come from different owners per mode: a full pass refetches
      // the whole account, an untargeted fast pass refetches views (pins, mute
      // and request state only change through a view), and a targeted fast pass
      // deliberately skips that scan and reconciles just the named conversation.
      let projections: ConversationProjection[] | null = null;
      // Set when this pass settled and painted the open thread above, so the
      // read-path reconcile below does not repeat that read. The lease is
      // captured too: if the reader reopened the thread during the remaining
      // awaits, the settle no longer covers the thread that is open now.
      let settledEarly = false;
      let settledLease: { conversationId: string } | null = null;
      // Set when this pass engaged the peer layer for the open thread. Its
      // import is durable but lands after the summary read that painted this
      // pass's rows, so the conversation list that read returned is not settled.
      let peerLooked = false;
      if (run === "full") {
        await owner.session.start(owner.handle.platform);
        // Resolve own end/block before considering cached media send eligibility.
        projections = await owner.session.refreshConversations();
        // Only a completed full pass earns the fast path: SYNC without current
        // projections would leave the composer unable to judge eligibility.
        owner.started = true;
        owner.peers?.start();
        // Recover what arrived while this device was not running before the
        // open thread is read: the frame that read publishes already carries
        // these rows, so its first paint is the complete thread instead of one
        // that silently gains a late increment. Fetch is bounded to 100 per
        // page; drain ordinary replay rather than treating one batch as
        // complete history. A tenth full page means more is waiting: rearm a
        // bounded follow-up and carry the open hold into it instead of closing
        // the sheet between the two pages.
        let more = false;
        for (let page = 0; page < 10; page++) {
          assertOwner(owner);
          more = await owner.session.sync(onRestore) >= 100;
          if (!more) break;
        }
        if (more) {
          drainContinues = true;
          owner.pendingRefresh = mergeRefresh(owner.pendingRefresh, ticketFor("full"));
        } else handRestoreToGate(owner);
      } else if (target === undefined) {
        // A content-free wake is the only notification a pin, mute or request
        // change produces. Refetching views here keeps the open conversation's
        // strip and state live instead of waiting for focus or a remount.
        projections = await owner.session.refreshConversations();
      } else {
        // Targeted wake: the hint named a conversation this account already
        // knows, so reconcile that conversation's durable thread (HEAD, state,
        // missing prefix, ACK) instead of paging every projection. There is no
        // per-conversation projection read; relationship state for the rest of
        // the account stays with the next full pass. The open thread is settled
        // here as well, not later: a hint is the first evidence of the new row,
        // so its settle-and-paint must not wait behind this pass's outbox, media
        // or peer work. The receive publishes the rows and then the ready gate
        // that covers them, so a subscriber never settles a frame under the
        // previous gate. The submit lane keeps its own refusal/one-retry path:
        // this read only moves the checkpoint that lane compares against forward.
        const early = target;
        // The lease this pass asks about, captured before the read. A receive
        // that ran under another lease or authority is not coverage of it.
        const earlyLease = owner.activeThread?.conversationId === early ? owner.activeThread : null;
        try {
          // A hint may already have started this exact read; this pass then
          // joins that one promise instead of reconciling the same conversation
          // again and racing its compare-and-set commit.
          const received = await receiveThread(owner, early);
          const coversEarly = received.request.conversationId === early
            && received.request.lease === earlyLease
            && received.request.generation === generation
            && received.request.authorityVersion === owner.authorityVersion
            && (earlyLease === null || owner.activeThread === earlyLease);
          // Only a receive that published the rows under this watched thread
          // earns the skip below; a thread switched or superseded meanwhile
          // still owes its own read, which the drain was already given.
          settledEarly = coversEarly && received.gated;
          settledLease = settledEarly ? earlyLease : null;
          if (received.published) historyPublished = true;
          if (received.failed && coversEarly) {
            // One conversation failing to reconcile is not an account outage:
            // let this pass finish, then ask for the authoritative full pass.
            owner.pendingRefresh = ticketFor("full");
          }
          // Wait out the summary read this receive handed off before asking the
          // peer layer. A receive that parked returned the running run's promise,
          // not its own, so this does not prove this read's list landed first.
          // What actually protects the import is `summarySettled` below requiring
          // `!peerLooked`, plus the revision fence in `materialiseSummaries`: a
          // pass that looked never takes the settled shortcut, and a scan that
          // began before a newer frame publishes nothing. The rows are already on
          // screen; only this pass waits here.
          if (received.settled) await received.settled;
          // Only now, with the rows and the ready gate that covers them already
          // published, is the peer layer asked. The hint is the first evidence
          // of the new row, so its settle-and-paint must never wait on a peer
          // look; a look an earlier pass left in flight cannot hold this frame
          // either. A body this look imports still reaches the reader through
          // `onImport` and through this pass's own reload below.
          if (early === owner.activeThread?.conversationId) peerLooked = await repairMissingPeerContent(owner);
          // The receipts the paint no longer waits for still go out now, before
          // this pass's unrelated flush, sync and media work.
          await drainDeferredAcks(owner);
        } catch (error) {
          // One conversation failing to reconcile is not an account outage: let
          // this pass finish, then ask for the authoritative full pass.
          if (current !== owner || owner.generation !== generation) throw error;
          owner.pendingRefresh = ticketFor("full");
        }
      }
      // Open/reconnect compare the active thread before pending SEND admission.
      // A thread failure stays gated while unrelated mailbox recovery can proceed.
      // A ready thread with a claimable row is met by flush's own reconcile before
      // that SEND, so this pass does not repeat the same state/HEAD read for it.
      // A hinted open thread was already settled and painted above.
      const flushMeetsThread = await flushMeetsActiveThread(owner);
      // A settle earned under a lease that has since been replaced does not
      // cover the thread that is open now.
      const stillSettled = settledEarly
        && (settledLease === null || owner.activeThread === settledLease);
      if (!stillSettled && !flushMeetsThread) {
        if (await reconcileActiveThread(owner)) historyPublished = true;
      }
      assertOwner(owner);
      // Untargeted fast wake: the reconcile above may have named bodies this
      // device's mailbox did not carry, so ask the peer layer for the open
      // thread once more. A targeted pass repaired its own conversation already.
      if (run === "fast" && target === undefined) peerLooked = await repairMissingPeerContent(owner);
      assertOwner(owner);
      let sendFailed = false, sendInFlight = false;
      let flushSync: number | null = null;
      // Set when this pass's own flush, mailbox read or media work may have moved
      // a message or outbox row, which is exactly what the conversation summaries
      // are built from.
      let summaryChanged = false;
      try {
        const flushed = await owner.session.flush();
        flushSync = flushed.sync;
        sendInFlight = flushed.inFlight;
        // Flush reports whether it had a queued row at all: a settled echo can
        // finish with no mailbox count, so `sync` alone cannot say whether this
        // pass moved a message row the summaries are built from.
        if (flushed.wrote) summaryChanged = true;
      } catch { sendFailed = true; }
      assertOwner(owner);
      // A pass that left the open thread to flush still owns a failed pass's gate:
      // meet it now, so a thread this pass could not progress is published as such
      // exactly as the read-path reconcile would have before dispatch.
      if (sendFailed && flushMeetsThread) {
        if (await reconcileActiveThread(owner)) historyPublished = true;
      }
      assertOwner(owner);
      // The full pass drained the mailbox before the thread's first paint; a
      // fast pass still owes its own page read here, after the frame it paints.
      if (run !== "full") {
        if (flushSync === null) {
          // Nothing was queued, so this pass still owes the mailbox read: it drains
          // the newest authorized page (persist + ACK). A non-empty page means more
          // is waiting: ask for one bounded follow-up pass rather than looping here
          // and holding the hint open. The follow-up stays scoped to the same
          // conversation when this pass was. Only a full page leaves the drain
          // still running, so only then does the open hold carry into the follow-up.
          const drained = await owner.session.sync(onRestore);
          if (drained > 0) {
            summaryChanged = true;
            if (drained >= 100) drainContinues = true;
            owner.pendingRefresh = mergeRefresh(owner.pendingRefresh, ticketFor("fast", target));
          }
        } else if (flushSync >= 100) {
          // Flush's own read settled this page; only a full one leaves more waiting.
          drainContinues = true;
          owner.pendingRefresh = mergeRefresh(owner.pendingRefresh, ticketFor("fast", target));
        }
      }
      // A committed incoming MEDIA parent is durable now, but the fast path
      // does not discover/download bytes. Publish catch-up promptly, then
      // coalesce one bounded full recovery instead of leaving a loading ghost.
      if (run === "fast" && owner.session.needsMediaDiscovery()) owner.pendingRefresh = ticketFor("full");
      let mediaFailed = false;
      // Uploading already-admitted photos is bounded (10 per pass) and is a no-op
      // when nothing is queued: a photo must never wait for the next full sweep.
      // The download/ACK sweep stays with the full pass. A pass that claimed an
      // upload wrote something the summaries are built from, so it must not take
      // the settled-summary shortcut below.
      try {
        const uploads = await owner.session.flushMedia();
        if (uploads.wrote) summaryChanged = true;
      } catch (error) { mediaFailed = true; reportMediaFailure("upload", error); }
      assertOwner(owner);
      if (run === "full") {
        // An outgoing failure must never starve independently authorized incoming
        // deliveries or lost-ACK settlement. Each session pass is bounded.
        try {
          const downloads = await owner.session.syncMedia();
          if (downloads.wrote) summaryChanged = true;
        } catch (error) { mediaFailed = true; reportMediaFailure("download", error); }
      }
      // A hint that landed while this pass was parked in outbox, mailbox or
      // media work is serviced here, before the frame that ends the pass. The
      // pass then covers that row instead of leaving it to the pass that only
      // starts once this one retires. Bounded: a stalled exchange never holds
      // this frame.
      if (await waitForRetainedReceive(owner)) historyPublished = true;
      // A receive this pass waited for already reloaded the conversation set, and
      // `summaryChanged` covers every summary-affecting write after it. A fast
      // pass therefore has nothing left for the account-wide summary read:
      // paying it again was the duplicate reload this pass used to run. A full
      // pass republishes projections and drains the mailbox afresh, so it always
      // reads the summaries; only its publication is skipped when nothing moved.
      // A peer look is not a write of this pass, but the import it can yield
      // lands behind the summary read that painted these rows, so the list that
      // read saw is not settled either.
      const summarySettled = historyPublished && run === "fast" && !sendFailed
        && !summaryChanged && !peerLooked;
      const finalReload = summarySettled
        ? { superseded: false, changed: false }
        : await reload(owner, undefined, historyPublished);
      assertOwner(owner);
      const projectionsNow = projections && authorityVersion === owner.authorityVersion
        ? Object.fromEntries(projections.map((projection) => [projection.conversationId, projection]))
        // An end/block/preference change or newer wake during a slow photo must
        // not restore this pass's earlier authority; the coalesced full pass
        // refetches. The live snapshot is what survives here: a mutation has
        // already revoked it, while a routine pass keeps the last accepted rows
        // so the conversation does not grey out for the length of the read.
        : snapshot.currentProjections;
      publish({ ...snapshot, status: "ready", error: mediaFailed ? "Some photos could not sync. Try again."
        : sendFailed ? "Some messages could not send. Try again." : null,
        currentProjections: projectionsNow,
        // Presentation follows the accepted set. A superseded pass published
        // null above, and the display a mutation already cleared stays cleared;
        // an ordinary pass carries the last accepted view unchanged.
        displayProjections: projectionsNow ?? snapshot.displayProjections ?? null });
      // Latency counts only a frame that actually became newly visible. A read
      // that changed nothing must not consume a waiting hint's sample.
      if (conversationId && finalReload.changed) markConversationPainted(conversationId);
      // Receipts a receive lane painted but did not wait to acknowledge: the
      // paint is already visible, so they settle inside this pass's budget
      // rather than delaying its final frame.
      void drainDeferredAcks(owner);
      if (mediaFailed || sendFailed || snapshot.threadSync?.mode === "error") retryRefresh(owner);
      // A send another lane is still attempting is not this pass's failure: its
      // own outcome settles it, and the retry is armed silently so a crashed
      // attempt is still retried once its claim lease lapses.
      else if (sendInFlight) retryRefresh(owner);
      else owner.retryAttempts = 0;
    } catch {
      if (current !== owner || owner.generation !== generation) return;
      // Local data remains primary and usable even if the server is unreachable.
      await reload(owner).catch(() => undefined);
      if (current === owner) {
        // A pass only speaks for the thread state it knew when it started. A
        // newer receive may already have published a ready gate under the
        // current lease; an unrelated transport failure must not turn it back
        // into an error. Only a pass that has published no newer gate may.
        const gate = snapshot.threadSync;
        const newerGate = owner.threadGateVersion !== gateAtStart && gate !== null
          && owner.activeThread !== null && gate.conversationId === owner.activeThread.conversationId;
        // This pass ended without a gate that finishes the restore it announced.
        if (!newerGate && owner.activeThread !== null) endRestoreGate(owner);
        publish({ ...snapshot, status: "offline", currentProjections: null,
          displayProjections: null,
          threadSync: newerGate ? gate
            : owner.activeThread ? { ...owner.activeThread, mode: "error", missing: null } : null,
          error: "Chat could not sync. Try again." });
      }
      retryRefresh(owner);
    } finally { if (!drainContinues) endRestoreDrain(owner); }
  };
  // Observe the existing promise, without adding an async settlement tick:
  // callers may request the next pass as soon as the ready/offline state emits.
  const releaseActivity = beginAppActivity();
  owner.refreshing = work().finally(() => {
    owner.refreshing = null;
    // A receive that committed receipts while this pass was finishing still
    // needs one owner for them; this is that one attempt, not a new schedule.
    void drainDeferredAcks(owner);
    const pending = owner.pendingRefresh;
    owner.pendingRefresh = null;
    if (pending && current === owner && owner.generation === generation) void requestRefresh(owner, pending.mode, pending.conversationId);
    releaseActivity();
  });
  return owner.refreshing;
}

/** The canonical auth owner calls this on sign-in/switch and clears it on every
 * sign-out path. Old rows disappear immediately, before any asynchronous close.
 * The serialized lifecycle also handles React StrictMode setup/cleanup/setup. */
export function setMessagingAccount(accountId: string | null, sessionId?: string | null): void {
  // This runs in a passive effect, so a throw here unmounts the entire tree and
  // takes every non-chat screen with it. An id that is not a UUID cannot be a
  // Supabase account, so chat stays closed for it instead: the additive lane
  // never becomes a way for the shell to fail.
  const next = accountId !== null && isUuid(accountId) && (sessionId===undefined || (sessionId!==null && isUuid(sessionId))) ? accountId : null;
  const nextSession=next===null ? undefined : sessionId;
  if (desiredAccount === next && desiredSession === nextSession) return;
  desiredAccount = next;
  desiredSession = nextSession;
  const ticket = ++generation;
  const prior = current;
  current = null;
  const closing = prior ? closeOwner(prior) : Promise.resolve();
  // Attach rejection handling immediately; lifecycle work may still be queued.
  const settledClose = closing.then(() => ({ ok: true as const }), () => ({ ok: false as const }));
  publish(next === null ? EMPTY_MESSAGING_SNAPSHOT : {
    accountId: next, status: "opening", conversations: [], currentProjections: null, displayProjections: null,
    threadSync: null, restoration: null, error: null, revision: 0,
  });
  const start = async () => {
    const closed = await settledClose;
    if (ticket !== generation || next === null) return;
    if (!closed.ok) throw new Error("Chat storage could not close");
    let handle: PlatformMessagingHandle | undefined;
    try {
      handle = await openPlatformMessagingHistory({ accountId: next, media: { backendUrl: getSupabaseBackendUrl() },
        ...(Capacitor.isNativePlatform() ? {} : { deviceId: webInstallationId() }) });
      if (ticket !== generation) { await closePlatformHandle(handle); return; }
      const owner: Owner = { handle, session: createSupabaseMessagingSession(handle.scope, handle.history,
        { sessionId: nextSession, platform: handle.platform }),
        generation: ticket, refreshing: null, pendingRefresh: null, started: false,
        authorityVersion: 0, activeThread: null, repairEvidence: new Map(), receiving: null, pendingReceive: null,
        leaseReceive: null, receiveWaiters: [], receiveSeq: 0, summaryWork: null, pendingSummary: null,
        threadGateVersion: 0,
        deferredAcks: [], restorations: new Map(), restoreHold: null, historyRevision: 0, threadCache: new Map(), retryTimer: null, retryAttempts: 0, detach: () => undefined };
      current = owner;
      // Scope belongs to this canonical owner. Native/browser signers remain in
      // its Supabase session; account switch closes peer jobs before storage.
      owner.peers=createPeerHistoryOwner(handle.scope,handle.history,{signal:owner.session.signal,
        backendUrl:getSupabaseBackendUrl(),active:()=>current===owner && owner.generation===generation
          && document.visibilityState==="visible" && navigator.onLine,
        rpc:owner.session.peerRpc,authority:owner.session.peerAuthority,signPeer:owner.session.signPeer,
        beforeImport:async()=>{assertOwner(owner);await owner.session.syncState();assertOwner(owner);},
        onImport:async()=>{assertOwner(owner);await reload(owner);assertOwner(owner);}});
      owner.detach = attachResume(owner);
      await reload(owner); // Publish local rows before attempting network work.
      void requestRefresh(owner, "full");
    } catch (error) {
      if (current?.generation === ticket) {
        const failed = current;
        current = null;
        await closeOwner(failed).catch(() => undefined);
      } else if (handle) await closePlatformHandle(handle).catch(() => undefined);
      throw error;
    }
  };
  lifecycle = lifecycle.then(start).catch((error: unknown) => {
    // The reader gets one actionable sentence; the cause goes to the log so a
    // release build can be diagnosed (loggingBehaviour is production).
    logError("[messaging] chat history open failed", error);
    if (ticket === generation && next !== null) publish({ ...snapshot, status: "error",
      error: "Chat history could not open. Try again." });
  });
}

export function clearMessagingRuntime(): void { setMessagingAccount(null); }

/** Push and other device-authorized consumers join this existing owner. Calling
 * from a deferred Auth effect is safe regardless of App effect ordering; no new
 * SDK listener or competing enrollment/storage lifetime is constructed. */
export async function ensureMessagingDevice(accountId: string, sessionId: string): Promise<void> {
  uuid(accountId); uuid(sessionId);
  setMessagingAccount(accountId, sessionId);
  // React StrictMode cleanup/setup replaces the ticket while this wait is in
  // flight. Join the newest lifetime for the same target instead of reading a
  // half-torn-down owner; a different target or sign-out fails closed.
  for (;;) {
    const ticket = generation;
    await lifecycle;
    if (ticket === generation) break;
    if (desiredAccount !== accountId || desiredSession !== sessionId) throw new Error("Messaging session changed");
  }
  const owner = ownerFor(accountId);
  if (desiredSession !== sessionId) throw new Error("Messaging session changed");
  await owner.session.prepare();
  assertOwner(owner);
}

/** Confirmed deletion for captured A, even after B becomes current. Ordinary
 * logout never calls this. Durable pending work belongs to the storage registry,
 * not this promise or the dismissible auth UI. No cleanup session/network work. */
export function purgeMessagingAccount(accountId: string): Promise<void> {
  const target = uuid(accountId);
  if (desiredAccount === target) setMessagingAccount(null);
  const admitted = beginMessagingAccountDeletion(target);
  // Handle rejection immediately while prior lifecycle work may still be queued.
  void admitted.catch(() => undefined);
  const cleanup = lifecycle.then(async () => {
    await admitted;
    await accountClosing.get(target);
    await purgePlatformMessagingAccount(target);
  });
  lifecycle = cleanup.catch(() => undefined);
  return cleanup;
}

/** Account-scoped wake only. Payloads never become message or receipt truth. */
export function invalidateMessaging(accountId: string): void {
  const owner = current;
  if (!owner || desiredAccount !== accountId || owner.handle.scope.accountId !== accountId || owner.generation !== generation) return;
  // A push is a message-scoped hint: settle messages fast, leave reconciliation
  // to focus/reconnect/relationship passes.
  void requestRefresh(owner, "fast");
}

export function refreshMessaging(accountId: string): Promise<void> {
  if (!current && desiredAccount === accountId) {
    // Explicit retry may reopen after a recoverable startup failure.
    const sessionId=desiredSession;
    setMessagingAccount(null);
    setMessagingAccount(accountId,sessionId);
    return lifecycle;
  }
  return requestRefresh(ownerFor(accountId), "full");
}

/**
 * A person asking for one more attempt. Automatic syncs park an attachment that
 * keeps failing so the app cannot loop on it; an explicit press lifts that park
 * before the refresh, otherwise the button would silently do nothing for five
 * minutes.
 */
export function retryMessagingMedia(accountId: string): Promise<void> {
  const owner = ownerFor(accountId);
  owner.session.clearMediaRetry();
  return requestRefresh(owner, "full");
}

export async function readMessagingThread(accountId: string, conversationId: string): Promise<StoredHumanMessage[]> {
  const owner = ownerFor(accountId);
  const rows = await owner.handle.history.listMessages(uuid(conversationId));
  assertOwner(owner);
  return rows;
}

/**
 * Bounded search across the signed-in account's own local message bodies. No
 * server RPC: the history adapters read only this device's visible rows, and an
 * empty query returns before any scan.
 */
export async function searchMessagingHistory(accountId: string, query: string,
  limit?: number): Promise<StoredHumanMessage[]> {
  const owner = ownerFor(accountId);
  if (typeof query !== "string" || !query.trim()) return [];
  const rows = await owner.handle.history.searchMessages(query, limit);
  assertOwner(owner);
  return rows;
}

/**
 * Message ids whose unsent copy is still inside its hidden hold window. The
 * transcript uses this only to offer "Report message"; bodies never enter the
 * thread state.
 */
export async function readMessagingUnsentHoldIds(accountId: string, conversationId: string): Promise<string[]> {
  const owner = ownerFor(accountId);
  const holds = await owner.handle.history.listUnsentHolds(uuid(conversationId));
  assertOwner(owner);
  return holds.map((hold) => hold.messageId);
}

/** The held body, read only at the moment a report is opened. */
export async function readMessagingUnsentHold(accountId: string, messageId: string): Promise<UnsentHold | null> {
  const owner = ownerFor(accountId);
  const hold = await owner.handle.history.getUnsentHold(uuid(messageId));
  assertOwner(owner);
  return hold;
}

/** A reported hold has served its purpose; remove it from this device. */
export async function purgeMessagingUnsentHold(accountId: string, messageId: string): Promise<void> {
  const owner = ownerFor(accountId);
  await owner.handle.history.deleteUnsentHold(uuid(messageId));
  assertOwner(owner);
}

export function getCachedMessagingThreadState(accountId: string, conversationId: string): MessagingThreadState | null {
  const owner = current;
  if (!owner || desiredAccount !== accountId || owner.handle.scope.accountId !== accountId || owner.generation !== generation) return null;
  const entry = owner.threadCache.get(conversationId);
  return entry?.revision === owner.historyRevision ? entry.value ?? null : null;
}

export async function readMessagingThreadState(accountId: string, conversationId: string): Promise<MessagingThreadState> {
  const owner = ownerFor(accountId);
  const id = uuid(conversationId), prior = owner.threadCache.get(id);
  if (prior?.revision === owner.historyRevision) {
    if (prior.value) return prior.value;
    if (prior.pending) return prior.pending;
  }
  const entry: { revision: number; value?: MessagingThreadState; pending?: Promise<MessagingThreadState> } = { revision: owner.historyRevision };
  owner.threadCache.delete(id); owner.threadCache.set(id, entry);
  // Bound memory; evicted threads remain durable in IndexedDB/SQLite.
  while (owner.threadCache.size > 5) owner.threadCache.delete(owner.threadCache.keys().next().value!);
  const pending = (async () => {
    const [messages, pending, attachments] = await Promise.all([
      owner.handle.history.listMessages(id), owner.handle.history.listOutbox(), owner.handle.history.listMedia(id),
    ]);
    assertOwner(owner);
    const ids = new Set(messages.map(message => message.id));
    const value = { messages, outbox: pending.filter(row => ids.has(row.messageId)), media: attachments.filter(row => ids.has(row.messageId)) };
    // A newer persistence revision supersedes an in-flight older read.
    if (entry.revision !== owner.historyRevision) return readMessagingThreadState(accountId, id);
    entry.value = value;
    return value;
  })();
  entry.pending = pending;
  try { return await pending; }
  finally { if (entry.pending === pending) entry.pending = undefined; }
}

/** Prepared immutable derivative bytes only; picker/normalization stays in the
 * canonical media pipeline. Caller retains both stable IDs across uncertain
 * admission errors, instead of generating a new message on retry. */
export async function sendMessagingMedia(accountId: string, conversationId: string, peerId: string, body: string,
  metadata: MediaMetadata, bytes: ArrayBuffer, replyToId?: string, createdAt?: number): Promise<string> {
  const owner = ownerFor(accountId), id = uuid(metadata.messageId);
  await owner.session.sendMedia({ id, conversationId: uuid(conversationId), authorId: uuid(accountId),
    recipientId: uuid(peerId), body, createdAt: createdAt ?? Date.now(),
    ...(replyToId ? { replyToId: uuid(replyToId) } : {}) }, metadata, bytes);
  assertOwner(owner);
  await reload(owner);
  // The upload/sync media lanes live on the full pass; a photo must not wait for
  // a later focus to start uploading.
  void requestRefresh(owner, "full");
  return id;
}

/**
 * A voice note is its own classification, not a photo with a caption: the same
 * verified attachment lane carries the bytes, and the message row records
 * `VOICE` so a receiver renders a player instead of an image.
 */
export async function sendMessagingVoice(accountId: string, conversationId: string, peerId: string,
  metadata: MediaMetadata, bytes: ArrayBuffer, replyToId?: string): Promise<string> {
  const owner = ownerFor(accountId), id = uuid(metadata.messageId);
  await owner.session.sendMedia({ id, conversationId: uuid(conversationId), authorId: uuid(accountId),
    recipientId: uuid(peerId), body: "", messageType: "VOICE", createdAt: Date.now(),
    ...(replyToId ? { replyToId: uuid(replyToId) } : {}) }, metadata, bytes);
  assertOwner(owner);
  await reload(owner);
  void requestRefresh(owner, "full");
  return id;
}

export async function readMessagingMedia(accountId: string, attachmentId: string): Promise<ArrayBuffer | null> {
  const owner = ownerFor(accountId);
  const bytes = await owner.handle.history.readMedia(uuid(attachmentId));
  assertOwner(owner); return bytes;
}

export async function downloadMessagingMedia(accountId: string, conversationId: string, attachmentId: string): Promise<void> {
  const owner = ownerFor(accountId);
  await owner.session.downloadMedia(uuid(conversationId), uuid(attachmentId));
  assertOwner(owner); await reload(owner);
}

/**
 * Report-linked first contact/message. The report id travels with the message so
 * the recipient can resolve the report live; it is never a copied snapshot and
 * it never changes a plain text send into a different capability.
 *
 * `onAdmitted` marks the durable boundary: the captured epoch and the committed
 * local outbox row exist. It runs as soon as that row is durable, without waiting
 * for the row's own SEND or the view refresh, so the composer can settle its
 * submitted draft immediately. It is fenced to this exact live owner and it can
 * never reopen an admission that already committed.
 *
 * A submit is dispatched on the session's own lane instead of behind the refresh
 * pass: the SEND leaves as soon as the row is durable, so views, the active
 * thread, state reads and any pass already running cannot delay it. A refusal or
 * a disconnected device only leaves the row in the outbox, where the ordinary
 * pass still settles its echo or retries it.
 *
 * `createdAt` is when the item was composed, not when it reached the network.
 * Items the user selected together share one value, so a receiver's media run
 * detector groups by selection instead of by upload latency. Omitting it stamps
 * the send time, which is what an ordinary text send means.
 */
export async function sendMessagingText(accountId: string, conversationId: string, peerId: string, body: string,
  contextReportId?: string, replyToId?: string, messageId?: string, onAdmitted?: () => void,
  createdAt?: number): Promise<string | { id: string; viewStale: true }> {
  const owner = ownerFor(accountId);
  const id = uuid(messageId ?? crypto.randomUUID());
  const conversation = uuid(conversationId);
  await owner.session.send({ id, conversationId: conversation, authorId: uuid(accountId), recipientId: uuid(peerId), body,
    createdAt: createdAt ?? Date.now(),
    ...(contextReportId ? { messageType: "TEXT" as const, contextReportId: uuid(contextReportId) } : {}),
    ...(replyToId ? { replyToId: uuid(replyToId) } : {}) });
  // The row is durable and the person is waiting, so its SEND leaves now on the
  // submit lane, ahead of the view read and the pass below. A lane failure is not
  // an admission failure: the row keeps its place in the outbox and the pass
  // reports the same way it always has. Either outcome that leaves the row
  // queued is handed to the retry schedule below, never dropped. The lane is
  // never awaited unbounded: its own exchange deadline ends the wait, and this
  // call's backstop ends one that never reached the exchange.
  const dispatched = canSubmitNow() ? settleLane(owner.session.sendNow(conversation, id).catch((error: unknown) => {
    logError("[messaging] chat submit lane failed", error);
    return "queued" as const;
  }), "queued" as const) : Promise.resolve("queued" as const);
  // The row and its exact identity are durable now. Report that boundary under
  // the same fence as assertOwner, without throwing: an account switch must not
  // call back into the previous thread, and presentation work must not turn a
  // committed message into a retryable admission failure.
  if (current === owner && owner.generation === generation && desiredAccount === owner.handle.scope.accountId) {
    try { onAdmitted?.(); } catch { /* presentation only; the row is committed */ }
  }
  // The lane's outcome is awaited before any reload below, because every history
  // read this caller makes is queued on the same durable turn as the lane's
  // claim: a publish issued here would sit in front of that claim and of the SEND
  // it leads to. The composer's optimistic bubble already covers the moment the
  // lane takes, and no lane is dispatched while offline, so a queued row is still
  // published immediately.
  const outcome = await dispatched;
  try {
    assertOwner(owner);
    // One publish settles whatever the lane reported: a queued row appears as the
    // durable queued row, and an accepted one as accepted on its own
    // acknowledgement. "Sending…" must not outlast that acceptance while a pass —
    // which can be superseded, parked behind another one, or abandoned — decides
    // when to reload.
    //
    // The frame is published before the account-wide summary scan, exactly as a
    // receive that writes rows publishes its own: the row is durable and this
    // revision is the whole of what the composer re-reads it under, so scanning
    // every conversation must not sit between an accepted send and the row that
    // shows it. The scan is still awaited here — its failure is what reports the
    // view as stale below — it simply no longer precedes the frame.
    await reload(owner, undefined, false, true);
  } catch {
    // The row is durable either way; a lane that could not send it still owes the
    // retry this submit would have armed below.
    if (outcome === "queued" && current === owner && owner.generation === generation) retryQueuedSubmit(owner, id);
    if (current === owner && owner.generation === generation) void requestRefresh(owner, "fast", conversation);
    return { id, viewStale: true };
  }
  // Settle this send and the peer's echo in the conversation that already named
  // itself: a targeted fast pass reconciles that thread instead of rescanning
  // every projection. Projections/media stay on full passes.
  const pass = requestRefresh(owner, "fast", conversation);
  if (outcome === "queued") {
    // The lane left the row durably queued: it could not claim it, it could not
    // run at all, or its attempt failed. The pass above is the first retry, but
    // a pass can be superseded, can already have drained its outbox, or can be
    // waiting on a stalled request. Check the row now and after the pass so a
    // real queued send gets a wake without arming one for a parked failure.
    retryQueuedSubmit(owner, id);
    void pass.then(() => retryQueuedSubmit(owner, id), () => undefined);
  }
  return id;
}

/** Connected-only one-time static share. There is no request-stage path and no
 * background tracking: the caller supplies one explicit coordinate. */
export async function sendMessagingLocation(accountId: string, conversationId: string, peerId: string,
  location: StaticLocation): Promise<string> {
  const owner = ownerFor(accountId);
  const id = uuid(crypto.randomUUID());
  await owner.session.send({ id, conversationId: uuid(conversationId), authorId: uuid(accountId), recipientId: uuid(peerId),
    body: "", messageType: "LOCATION", location, createdAt: Date.now() });
  assertOwner(owner);
  await reload(owner);
  // Static location settles on the canonical echo, not on a media/projection sweep.
  void requestRefresh(owner, "fast");
  return id;
}

/** Explicit user recovery, never called by wake/retry. Re-admit the exact old
 * identity as TEXT only after the user chose to send the displayed text alone. */
export async function recoverMessagingText(accountId: string, conversationId: string, messageId: string): Promise<void> {
  const owner = ownerFor(accountId), history = owner.handle.history;
  const message = await history.getMessage(uuid(messageId));
  const queued = (await history.listOutbox()).find((entry) => entry.messageId === messageId);
  assertOwner(owner);
  if (!message || message.conversationId !== uuid(conversationId) || message.authorId !== accountId
    || message.server || message.unsentAt !== undefined || message.messageType || !message.body.trim()
    || queued?.status !== "NEEDS_REVIEW") throw new Error("Message no longer needs review");
  await owner.session.send(message);
  assertOwner(owner); await reload(owner); void requestRefresh(owner, "fast");
}

/**
 * Explicit user retry of one failed queued send. Rebinds it to the relationship
 * boundary the user is acting in, then flushes.
 *
 * This is the only path allowed to move a stored boundary. An automatic flush
 * deliberately refuses a stale send instead of recasting it, so a retry that
 * only re-flushed the same row could never succeed — the row has to be rebound
 * first, and only a human choosing "Retry" may authorize that.
 */
export async function retryMessagingMessage(accountId: string, conversationId: string, messageId: string): Promise<void> {
  const owner = ownerFor(accountId);
  const message = await owner.handle.history.getMessage(uuid(messageId));
  if (!message || message.conversationId !== uuid(conversationId) || message.authorId !== accountId) {
    throw new Error("Message unavailable");
  }
  await owner.session.retryOutgoing(messageId);
  assertOwner(owner);
  await reload(owner);
  try {
    await owner.session.flush();
  } finally {
    // The rebind already happened, so show the real durable state even when the
    // resend fails again.
    assertOwner(owner);
    await reload(owner);
    void requestRefresh(owner, "fast");
  }
}

export async function markMessagingConversationRead(accountId: string, conversationId: string, throughSequence: number): Promise<void> {
  const owner = ownerFor(accountId);
  await owner.handle.history.markConversationRead(uuid(conversationId), throughSequence);
  assertOwner(owner);
  await reload(owner);
}

function receiptOwner(accountId: string, conversationId: string) {
  const owner = ownerFor(accountId);
  const projections = snapshot.currentProjections;
  const view = projections?.[uuid(conversationId)];
  if (snapshot.status !== "ready" || !projections || view?.mode !== "CONNECTED" || view.ownBlocked) {
    throw new Error("Receipt context unavailable");
  }
  return { owner, projections };
}

export async function fetchMessagingReceiptView(accountId: string, conversationId: string, messageIds: string[], signal: AbortSignal) {
  const { owner, projections } = receiptOwner(accountId, conversationId);
  const value = await owner.session.receiptView(conversationId, messageIds, signal);
  assertOwner(owner);
  if (signal.aborted || snapshot.currentProjections !== projections || snapshot.status !== "ready") throw new Error("Receipt context changed");
  if (value.readIds.length) {
    // The returned ids reduce to one conversation watermark inside history, so a
    // receipt round no longer writes one fact row per message.
    await owner.handle.history.markPeerReadThrough(conversationId, value.readIds);
    assertOwner(owner);
    await reload(owner);
  }
  return value;
}

export async function observeMessagingReceipt(accountId: string, conversationId: string, context: string, messageId: string, signal: AbortSignal) {
  const { owner, projections } = receiptOwner(accountId, conversationId);
  const value = await owner.session.observeReceipt(conversationId, context, messageId, signal);
  assertOwner(owner);
  if (signal.aborted || snapshot.currentProjections !== projections || snapshot.status !== "ready") throw new Error("Receipt context changed");
  if (value) {
    // The observation is one watermark position, so there is no transcript scan
    // and no per-message write: the observed message itself supplies the
    // boundary, and every known inbound message below it reads as observed.
    const observed = await owner.handle.history.getMessage(uuid(messageId));
    const boundary = observed && observed.conversationId === uuid(conversationId)
      && observed.authorId !== uuid(accountId) && observed.recipientId === uuid(accountId)
      && observed.unsentAt === undefined ? observed.server?.sequence : undefined;
    if (boundary !== undefined) {
      await owner.handle.history.markReceiptObservedThrough(conversationId, boundary);
      assertOwner(owner);
      await reload(owner);
    }
  }
  return value;
}

export async function requestMessagingConversation(accountId: string, peerId: string): Promise<string> {
  const owner = ownerFor(accountId);
  const id = await owner.session.request(uuid(peerId));
  assertOwner(owner);
  await requestRefresh(owner, "full");
  assertOwner(owner);
  return id;
}

/** Explicit preference intent, never an optimistic cached-state toggle. */
export async function setMessagingMuted(accountId: string, conversationId: string, muted: boolean): Promise<void> {
  const owner = ownerFor(accountId), id = uuid(conversationId);
  if (snapshot.status !== "ready" || typeof snapshot.currentProjections?.[id]?.ownMuted !== "boolean") {
    throw new Error("Sync this chat before changing notifications");
  }
  // A mute toggle is an ordinary in-place change, not a revocation of the
  // conversation: the pane keeps painting the last accepted projection while
  // the request runs, exactly like a focus refresh, so the switch and its
  // neighbours never blank out into "can change once this chat loads".
  invalidateAuthority(owner, { keepDisplay: true, keepLive: true });
  try {
    await owner.session.setMuted(id, muted);
    assertOwner(owner);
  } finally {
    if (current === owner && owner.generation === generation) await requestRefresh(owner, "full");
  }
}

/** Pin or unpin one message in a connected conversation. The server owns the
 * shared three-item limit; a refresh carries the result to every device. */
export async function pinMessagingMessage(accountId: string, conversationId: string,
  messageId: string, pinned: boolean): Promise<void> {
  const owner = ownerFor(accountId), id = uuid(conversationId), target = uuid(messageId);
  if (typeof pinned !== "boolean") throw new Error("Invalid pin state");
  if (snapshot.status !== "ready" || !Array.isArray(snapshot.currentProjections?.[id]?.pinnedMessageIds)) {
    throw new Error("Sync this chat before pinning messages");
  }
  invalidateAuthority(owner);
  try {
    await owner.session.setPinned(id, target, pinned);
    assertOwner(owner);
  } finally {
    if (current === owner && owner.generation === generation) await requestRefresh(owner, "full");
  }
}

export async function changeMessagingRelationship(accountId: string, conversationId: string,
  action: "accept" | "end" | "block" | "hide" | "unhide" | "decline"): Promise<void> {
  const owner = ownerFor(accountId);
  invalidateAuthority(owner);
  try {
    if (action === "hide" || action === "unhide" || action === "decline") {
      const operations = { hide: "HIDE", unhide: "UNHIDE", decline: "DECLINE" } as const;
      await owner.session.setPrivateState(uuid(conversationId), operations[action]);
    } else await owner.session[action](uuid(conversationId));
    assertOwner(owner);
  } finally {
    if (current === owner && owner.generation === generation) await requestRefresh(owner, "full");
  }
}

/**
 * Shared block/unblock intent from any surface (thread, profile, settings) runs
 * through the live session's media fence. A pending photo upload or download can
 * then never commit under the authority the user just revoked. The server stays
 * authoritative; this only stops local work that is already in flight.
 */
export async function runMessagingAuthorityAction<T>(accountId: string | null, work: () => Promise<T>): Promise<T> {
  const owner = current;
  if (!accountId || !owner || desiredAccount !== accountId
    || owner.handle.scope.accountId !== accountId || owner.generation !== generation) return work();
  invalidateAuthority(owner);
  try {
    return await owner.session.fence(work);
  } finally {
    if (current === owner && owner.generation === generation) void requestRefresh(owner, "full");
  }
}

export async function fetchMessagingPreferences(accountId: string): Promise<MessagingPreferences> {
  const owner = ownerFor(accountId);
  const preferences = await owner.session.getPreferences();
  assertOwner(owner);
  return preferences;
}

export async function removeMessagingMessage(accountId: string, conversationId: string, messageId: string, unsend: boolean): Promise<void> {
  const owner = ownerFor(accountId);
  invalidateAuthority(owner);
  await owner.session.removeMessage(uuid(conversationId), uuid(messageId), unsend);
  assertOwner(owner);
  await reload(owner);
  void requestRefresh(owner, "full");
}

export async function clearMessagingConversation(accountId: string, conversationId: string, throughSequence: number): Promise<void> {
  const owner = ownerFor(accountId);
  invalidateAuthority(owner);
  await owner.session.clearConversation(uuid(conversationId), throughSequence);
  assertOwner(owner);
  await reload(owner);
  void requestRefresh(owner, "full");
}

export async function setMessagingPreference(accountId: string, key: keyof MessagingPreferences, enabled: boolean): Promise<MessagingPreferences> {
  const owner = ownerFor(accountId);
  invalidateAuthority(owner);
  try {
    if (key === "openMessages") await owner.session.setOpenMessages(enabled);
    else if (key === "readReceipts") await owner.session.setReadReceipts(enabled);
    else throw new Error("Invalid chat preference");
    assertOwner(owner);
    return await fetchMessagingPreferences(accountId);
  } finally {
    if (current === owner && owner.generation === generation) void requestRefresh(owner, "full");
  }
}
