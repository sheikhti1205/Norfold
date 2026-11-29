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
import { markConversationPainted, markHintReceived } from "./latency";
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
  /** Last fully fetched projection set in this live account lifetime. Cleared
   * when offline/refreshing; cached local projections are kept separately. */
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
/** What one single-flight thread read managed to publish. */
interface ReceiveResult {
  /** This call published the conversation's durable rows. */
  painted: boolean;
  /** The watched thread it captured was still open and received its ready gate. */
  gated: boolean;
  /** This call's own read failed; the ordinary pass owns the error and retry. */
  failed: boolean;
  /** The request was deferred behind a read for another thread. */
  deferred: boolean;
}
/** The one receive in flight for an owner, shared by hints and the ordinary pass. */
interface ReceiveOperation {
  conversationId: string;
  promise: Promise<ReceiveResult>;
}
const RECEIVE_DEFERRED: ReceiveResult = { painted: false, gated: false, failed: false, deferred: true };
const RECEIVE_FAILED: ReceiveResult = { painted: false, gated: false, failed: true, deferred: false };
const RECEIVE_SKIPPED: ReceiveResult = { painted: false, gated: false, failed: false, deferred: false };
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
   * One coalesced follow-up, newest wins. A hint naming another thread replaces
   * whatever waited: a receive is idempotent toward the current head, so the
   * newest request supersedes a stale one instead of appending behind it.
   */
  pendingReceive: string | null;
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
  const key = "findback.messaging.installation.v1";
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

/** `shouldPublish` is re-evaluated at the publication point, so a caller can
 * refuse a frame whose authority changed during these reads. */
async function reload(owner: Owner, shouldPublish: () => boolean = () => true): Promise<boolean> {
  const revision = ++owner.historyRevision;
  const conversations = await owner.handle.history.listConversations();
  assertOwner(owner);
  // Refresh previously opened threads before publishing the revision, avoiding
  // blank/stale frames on navigation. The cache never holds live authority.
  await Promise.all([...owner.threadCache.keys()].map(id => readMessagingThreadState(owner.handle.scope.accountId, id)));
  assertOwner(owner);
  if (revision !== owner.historyRevision || !shouldPublish()) return false;
  publish({ ...snapshot, localReady: true, conversations, revision: snapshot.revision + 1 });
  return true;
}

/**
 * Revoke live receipt/relationship authority. `authorityVersion` always moves,
 * so a pass already in flight can never republish what this invalidation
 * revoked.
 *
 * Presentation is a separate question. An ordinary focus/visibility/online
 * refresh keeps the last accepted display snapshot, so dependent rows and
 * labels do not unmount for the length of a network pass. Every other
 * invalidation — mute/pin/relationship/clear/preference work, offline and
 * error — drops it immediately, because those are exactly the moments a stale
 * affordance would offer an action the account may no longer perform. A pass
 * that was already queued cannot bring it back: publication carries whatever is
 * published at that moment, never the caller's captured view.
 */
function invalidateAuthority(owner: Owner, options?: { keepDisplay?: boolean }) {
  owner.authorityVersion++;
  if (current === owner) publish({ ...snapshot, currentProjections: null,
    ...(options?.keepDisplay ? {} : { displayProjections: null }),
    threadSync: owner.activeThread ? { ...owner.activeThread, mode: "checking", missing: null } : null });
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

async function reconcileActiveThread(owner: Owner) {
  const thread = owner.activeThread;
  if (!thread) return;
  const authorityVersion = owner.authorityVersion;
  const live = () => current === owner && owner.generation === generation && owner.activeThread === thread
    && owner.authorityVersion === authorityVersion;
  // The same single-flight read a hint uses. A pass that reaches this thread
  // while a hint's receive is painting it joins that read instead of repeating
  // it, and the receive publishes the gate under its own captured lease.
  const result = await receiveThread(owner, thread.conversationId);
  if (result.failed && live()) publish({ ...snapshot, threadSync: { ...thread, mode: "error", missing: null } });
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
 */
async function repairMissingPeerContent(owner: Owner): Promise<void> {
  const peers = owner.peers, thread = owner.activeThread;
  if (!peers || !thread) return;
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
    return;
  }
  let newest = 0;
  for (const record of missing) if (record.position > newest) newest = record.position;
  const evidence = `${missing.length}:${newest}:${head ? `${head.streamId}:${head.revision}` : "-"}`;
  if (owner.repairEvidence.get(conversationId) === evidence) return;
  // Only a look the peer layer actually admitted is remembered: a request the
  // floor refuses leaves this evidence unclaimed, so the next pass can still
  // buy the look once the window opens. Keyed by conversation so two threads
  // with missing bodies cannot evict each other's gate and re-buy their looks.
  if (peers.repair(conversationId)) owner.repairEvidence.set(conversationId, evidence);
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
 */
async function receiveOnce(owner: Owner, conversationId: string): Promise<ReceiveResult> {
  const generationAtStart = generation, authorityVersion = owner.authorityVersion;
  // Captured before the first await. A receive that started on one watched
  // thread must never publish a gate after the reader moved on, and a replaced
  // owner or a revoked authority must not publish at all.
  const thread = owner.activeThread?.conversationId === conversationId ? owner.activeThread : null;
  // Deliberately not conditioned on the projections: a pass that starts while the
  // last frame said "offline" still reconciles this conversation, and its rows are
  // as durable as any other. The account scope is enforced by the read itself.
  const live = () => current === owner && owner.generation === generationAtStart
    && owner.authorityVersion === authorityVersion
    && (thread === null || owner.activeThread === thread);
  let acks: (() => Promise<void>) | undefined;
  try {
    // Account state is reused when this pass already established it (the whole
    // submit/flush turn holds one), and the account replay inside
    // `reconcileConversation` remains the recovery path when it has not. The
    // conversation's own erasure/block/end state entries travel in its prefix,
    // so no authoritative change is skipped either way.
    const reconciled = await owner.session.reconcileConversation(conversationId, (gate) => {
      if (live() && thread && gate.mode !== "ready") publish({ ...snapshot, threadSync: {
        conversationId, mode: gate.mode, missing: gate.missing,
        ...(gate.mode === "blocking" ? { reason: gate.reason } : {}),
      } });
    }, true, undefined, true);
    acks = reconciled.settleAcks;
    if (!live()) return RECEIVE_SKIPPED;
    // A publish, not just a durable apply, is the gate's precondition: reload
    // refuses when a newer revision or a changed authority superseded it.
    const published = await reload(owner, live);
    if (!published || !live()) return RECEIVE_SKIPPED;
    if (thread) publish({ ...snapshot, threadSync: {
      conversationId, mode: "ready", missing: 0, appliedRevision: snapshot.revision,
    } });
    markConversationPainted(conversationId);
    return { painted: true, gated: thread !== null, failed: false, deferred: false };
  } catch {
    // A read this operation could not complete is not its claim to report: the
    // ordinary pass still owns the gate, the error and the retry schedule.
    return RECEIVE_FAILED;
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

/**
 * Start or join the receive for one conversation, or hold one pending ticket.
 *
 * The newest hint wins the single pending slot. A receive is idempotent toward
 * the conversation's current head, so superseding a stale queued request costs
 * nothing, and appending to a list would only describe a deeper queue. A call
 * for the thread already in flight joins that same promise.
 */
function receiveThread(owner: Owner, conversationId: string): Promise<ReceiveResult> {
  const running = owner.receiving;
  if (running) {
    if (running.conversationId === conversationId) return running.promise;
    owner.pendingReceive = conversationId;
    return Promise.resolve(RECEIVE_DEFERRED);
  }
  const op: ReceiveOperation = { conversationId, promise: Promise.resolve(RECEIVE_DEFERRED) };
  owner.receiving = op;
  const run = receiveOnce(owner, conversationId);
  op.promise = run;
  void run.then(() => {
    if (owner.receiving !== op) return;
    owner.receiving = null;
    const next = owner.pendingReceive;
    owner.pendingReceive = null;
    // A pass that is still running settles what this read committed; otherwise
    // the lane does it once on its way out. Neither is a retry schedule.
    if (!owner.refreshing) void drainDeferredAcks(owner);
    if (next !== null && current === owner && owner.generation === generation
      && conversationTarget(owner, next)) void receiveThread(owner, next);
  }, () => undefined);
  return run;
}

/** One active transcript lease; closing/switching cannot publish a late old gate.
 * Network work stays in the ordinary serialized refresh owner, never a UI lane. */
export function watchMessagingThread(accountId: string, conversationId: string): () => void {
  const owner = ownerFor(accountId), thread = { conversationId: uuid(conversationId) };
  owner.activeThread = thread;
  publish({ ...snapshot, threadSync: { ...thread, mode: "checking", missing: null } });
  void requestRefresh(owner, "full");
  return () => {
    if (owner.activeThread !== thread) return;
    owner.activeThread = null;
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
    // A hint does not wait for the running pass to finish its outbox, mailbox,
    // media and reload work: that pass may be parked anywhere. The targeted
    // receive paints the named thread now, and the pass that follows joins it
    // rather than repeating it. With no pass running, that pass's own targeted
    // branch starts this same operation.
    if (target !== undefined && owner.refreshing) void receiveThread(owner, target);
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
  // The accepted presentation survives that drop: a routine wake must not blank
  // every dependent row just because the authority read is in flight.
  if (mode === "full") invalidateAuthority(owner, { keepDisplay: true });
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
    let finishRestore: (() => void) | undefined;
    const onRestore = (missing: number) => {
      if (missing > 10 && !finishRestore) finishRestore = beginRestoration(owner, "history", missing);
    };
    const authorityVersion = owner.authorityVersion;
    try {
      assertOwner(owner);
      if (run === "full") publish({ ...snapshot, currentProjections: null });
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
      // read-path reconcile below does not repeat that read.
      let settledEarly = false;
      if (run === "full") {
        await owner.session.start(owner.handle.platform);
        // Resolve own end/block before considering cached media send eligibility.
        projections = await owner.session.refreshConversations();
        // Only a completed full pass earns the fast path: SYNC without current
        // projections would leave the composer unable to judge eligibility.
        owner.started = true;
        owner.peers?.start();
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
        try {
          // A hint may already have started this exact read; this pass then
          // joins that one promise instead of reconciling the same conversation
          // again and racing its compare-and-set commit.
          const received = await receiveThread(owner, early);
          // Only a receive that published the rows under this watched thread
          // earns the skip below; a thread switched or superseded meanwhile
          // still owes its own read.
          settledEarly = received.gated;
          if (received.failed) {
            // One conversation failing to reconcile is not an account outage:
            // let this pass finish, then ask for the authoritative full pass.
            owner.pendingRefresh = ticketFor("full");
          } else if (received.deferred) {
            // Another thread held the single receive; this conversation is
            // still owed a pass of its own rather than a silent skip.
            owner.pendingRefresh = mergeRefresh(owner.pendingRefresh, ticketFor("fast", early));
          }
          // Only now, with the rows and the ready gate that covers them already
          // published, is the peer layer asked. The hint is the first evidence
          // of the new row, so its settle-and-paint must never wait on a peer
          // look; a look an earlier pass left in flight cannot hold this frame
          // either. A body this look imports still reaches the reader through
          // `onImport` and through this pass's own reload below.
          if (early === owner.activeThread?.conversationId) await repairMissingPeerContent(owner);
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
      if (!settledEarly && !flushMeetsThread) await reconcileActiveThread(owner);
      assertOwner(owner);
      // Untargeted fast wake: the reconcile above may have named bodies this
      // device's mailbox did not carry, so ask the peer layer for the open
      // thread once more. A targeted pass repaired its own conversation already.
      if (run === "fast" && target === undefined) await repairMissingPeerContent(owner);
      assertOwner(owner);
      let sendFailed = false, sendInFlight = false;
      let flushSync: number | null = null;
      try {
        const flushed = await owner.session.flush();
        flushSync = flushed.sync;
        sendInFlight = flushed.inFlight;
      } catch { sendFailed = true; }
      assertOwner(owner);
      // A pass that left the open thread to flush still owns a failed pass's gate:
      // meet it now, so a thread this pass could not progress is published as such
      // exactly as the read-path reconcile would have before dispatch.
      if (sendFailed && flushMeetsThread) await reconcileActiveThread(owner);
      assertOwner(owner);
      if (run === "full") {
        // Fetch is bounded to 100. Drain ordinary replay rather than treating
        // one batch as complete history. Limit work per wake.
        for (let page = 0; page < 10; page++) {
          assertOwner(owner);
          if (await owner.session.sync(onRestore) < 100) break;
        }
      } else if (flushSync === null) {
        // Nothing was queued, so this pass still owes the mailbox read: it drains
        // the newest authorized page (persist + ACK). A non-empty page means more
        // is waiting: ask for one bounded follow-up pass rather than looping here
        // and holding the hint open. The follow-up stays scoped to the same
        // conversation when this pass was.
        if (await owner.session.sync(onRestore) > 0) {
          owner.pendingRefresh = mergeRefresh(owner.pendingRefresh, ticketFor("fast", target));
        }
      } else if (flushSync >= 100) {
        // Flush's own read settled this page; only a full one leaves more waiting.
        owner.pendingRefresh = mergeRefresh(owner.pendingRefresh, ticketFor("fast", target));
      }
      // A committed incoming MEDIA parent is durable now, but the fast path
      // does not discover/download bytes. Publish catch-up promptly, then
      // coalesce one bounded full recovery instead of leaving a loading ghost.
      if (run === "fast" && owner.session.needsMediaDiscovery()) owner.pendingRefresh = ticketFor("full");
      let mediaFailed = false;
      // Uploading already-admitted photos is bounded (10 per pass) and is a no-op
      // when nothing is queued: a photo must never wait for the next full sweep.
      // The download/ACK sweep stays with the full pass.
      try { await owner.session.flushMedia(); } catch (error) { mediaFailed = true; reportMediaFailure("upload", error); }
      assertOwner(owner);
      if (run === "full") {
        // An outgoing failure must never starve independently authorized incoming
        // deliveries or lost-ACK settlement. Each session pass is bounded.
        try { await owner.session.syncMedia(); } catch (error) { mediaFailed = true; reportMediaFailure("download", error); }
      }
      await reload(owner);
      assertOwner(owner);
      const projectionsNow = projections && authorityVersion === owner.authorityVersion
        ? Object.fromEntries(projections.map((projection) => [projection.conversationId, projection]))
        // An end/block/preference change or newer wake during a slow photo must
        // not restore earlier receipt authority; the coalesced full pass refetches.
        : run === "full" ? null : snapshot.currentProjections;
      publish({ ...snapshot, status: "ready", error: mediaFailed ? "Some photos could not sync. Try again."
        : sendFailed ? "Some messages could not send. Try again." : null,
        currentProjections: projectionsNow,
        // Presentation follows the accepted set. A superseded pass published
        // null above, and the display a mutation already cleared stays cleared;
        // an ordinary pass carries the last accepted view unchanged.
        displayProjections: projectionsNow ?? snapshot.displayProjections ?? null });
      if (conversationId) markConversationPainted(conversationId);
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
      if (current === owner) publish({ ...snapshot, status: "offline", currentProjections: null,
        displayProjections: null,
        threadSync: owner.activeThread ? { ...owner.activeThread, mode: "error", missing: null } : null,
        error: "Chat could not sync. Try again." });
      retryRefresh(owner);
    } finally { finishRestore?.(); }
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
        deferredAcks: [], restorations: new Map(), historyRevision: 0, threadCache: new Map(), retryTimer: null, retryAttempts: 0, detach: () => undefined };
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
    await reload(owner);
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
    // waiting on a stalled request. The existing bounded retry is asked for now,
    // so even a stalled pass cannot leave the row waiting for an unrelated wake,
    // and again once this pass settles.
    retryRefresh(owner);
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
    await owner.handle.history.saveMessageReadFact(conversationId, value.readIds, "readByPeer");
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
    const messages = await owner.handle.history.listMessages(conversationId);
    const boundary = messages.find(message => message.id === messageId)?.server?.sequence;
    if (boundary !== undefined) {
      // The accepted observation is a watermark. Older known inbound messages
      // need not be re-observed on every scroll or refresh.
      await owner.handle.history.saveMessageReadFact(conversationId, messages.filter(message => message.recipientId === accountId
        && message.unsentAt === undefined && message.server && message.server.sequence <= boundary).map(message => message.id), "receiptObserved");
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
  invalidateAuthority(owner);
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
