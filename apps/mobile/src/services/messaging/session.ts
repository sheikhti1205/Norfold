import type { HumanMessage, MessageType, MessagingHistory, MessagingScope, OutboxEntry, OutgoingAttempt, StoredHumanMessage } from "./history";
import { copyContextMessage, copyLocationMessage, copyMediaMessage, copyOutgoingMessage, copyMessage, positiveSequence, uuid } from "./validation";
import { copyMailboxEnvelope as mailbox } from "./mailbox";
import { assessConversationHead, copyConversationHead, type ConversationGate, type ConversationHead, type ConversationUnavailable } from "./conversationHead";
import { reconcileConversation as applyConversationPrefix } from "./conversationReconciliation";
import { copyConversationProjection, type ConversationProjection } from "./conversationIndex";
import { copyStateEnvelope, type StateChangeEnvelope } from "./stateChanges";
import { copyMediaMetadata, sameMediaIdentity, type MediaMetadata } from "./media";
import type { createMediaTransport, MediaDelivery } from "./mediaTransport";
import { PhotoUnavailableError } from "./mediaTransport";
import { logError } from "../../utils/log";

type MediaTransportFactory = (scope: MessagingScope, signal: AbortSignal) => ReturnType<typeof createMediaTransport>;

type ChatAction = "REGISTER" | "CREATE" | "ACCEPT" | "END" | "BLOCK" | "SEND" | "SEND_BATCH" | "SYNC" | "ACK" | "RECEIPT_VIEW" | "RECEIPT_OBSERVE" | "RECEIPTS" | "VIEWS" | "PRIVATE" | "PREFERENCES" | "CONTACT_MODE" | "MUTE" | "PIN"
  | "STATE_SYNC" | "STATE_ACK" | "UNSEND" | "DELETE_FOR_ME" | "CLEAR_FOR_ME" | "HEAD" | "CONVERSATION_SYNC"
  | "CONVERSATION_FOLLOW"
  | "ACK_CONVERSATION";
export interface MessagingPreferences { openMessages: boolean; readReceipts: boolean }
export type MessagingRpc = (input: MessagingScope & {
  action: ChatAction;
  args: Record<string, unknown>;
  signal: AbortSignal;
}) => Promise<unknown>;

/**
 * Upper bound on one send exchange — a SEND from the submit lane or a
 * SEND_BATCH from a pass. A normal send on a slow mobile connection fits well
 * inside it, and nothing leaves a person waiting on a request the network has
 * already abandoned. The wake kick keeps its own, shorter bound.
 */
export const MESSAGING_SEND_DEADLINE_MS = 20_000;

/**
 * Upper bound on one exchange of any kind, and on one outgoing turn.
 *
 * The row's crash lease lasts a minute, so a request the network never answers
 * used to hold whatever waited on it — the exclusive send turn, the state tail,
 * or the whole flush pass — until a reload. Only the SEND carried a bound, so a
 * stalled state, head or mailbox read parked the outbox in memory with nothing
 * left on the wire. Every exchange now ends at this bound and fails exactly like
 * a refused send: the lane is released, the pass reports, and the durable row
 * keeps its bounded retry.
 */
const MESSAGING_REQUEST_DEADLINE_MS = MESSAGING_SEND_DEADLINE_MS;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid messaging response");
  return value as Record<string, unknown>;
}

/**
 * Waits for one exchange, but never past a request that already ended.
 *
 * A transport that ignores its signal must not keep the caller — and the send
 * turn it holds — waiting on a promise nothing will settle.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal, closed: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(closed());
    signal.addEventListener("abort", stop, { once: true });
    work.then(
      (value) => { signal.removeEventListener("abort", stop); resolve(value); },
      (failure) => { signal.removeEventListener("abort", stop); reject(failure); },
    );
    if (signal.aborted) stop();
  });
}

const sendTails = new Map<string, Promise<unknown>>();

class SendRepairFailed {
  constructor(readonly error: unknown) {}
}

/**
 * A send turn whose budget ended before the exclusive lane was granted.
 *
 * Nothing was claimed and nothing was sent: another lane — another session of
 * the same installation, or an attempt that had not finished — held the turn for
 * the whole window. The durable row is exactly as the submit left it, so this is
 * not a refused send: the caller keeps its retry armed instead of telling the
 * reader that a message it never attempted failed.
 */
class SendLaneExpired extends Error {
  constructor() { super("Messaging send lane busy"); this.name = "SendLaneExpired"; }
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

function outgoingRetryAt(error: unknown, attempt: number): number | null {
  if (error instanceof SendRepairFailed) return null;
  const code = errorCode(error);
  if (typeof code === "string" && /^23[0-9A-Z]{3}$/.test(code)) return null;
  switch (code) {
    case "42501":
    case "22023": return null;
    case "55P03":
    case "PGRST003":
    // Network errors, 5xx and unknown responses without a permanent body code.
    // falls through
    default: {
      const ceiling = Math.min(30_000, 2_000 * 2 ** Math.min(attempt - 1, 4));
      return Date.now() + Math.floor(ceiling * (0.5 + Math.random() / 2));
    }
  }
}

/**
 * A row another lane already holds: its claim lease is a minute against a
 * twenty-second exchange, so a live lease means that attempt is still in its own
 * bounded window and will settle the row itself.
 */
function outgoingInFlight(row: OutboxEntry): boolean {
  return row.status === "SENDING" && !row.accepted && (row.leaseUntil ?? 0) > Date.now();
}

/** A row no attempt is going to settle: a cooldown, or a lease that lapsed when
 * its attempt died. Only these keep the caller's retry armed. */
function outgoingNeedsWake(row: OutboxEntry): boolean {
  return row.status === "FAILED" ? row.nextAttemptAt !== undefined
    : row.status === "SENDING" && !row.accepted && !outgoingInFlight(row);
}

/**
 * Client limits for one batch, tighter than the server's own 1..50 items and
 * 1 MiB envelope. Whichever budget is reached first ends the batch, and one
 * message is never split across two calls.
 */
const BATCH_MAX_ITEMS = 50;
const BATCH_MAX_BODY_UNITS = 100_000;
/**
 * Outcome codes that permanently park the entry they name, matching exactly the
 * single-send refusals `outgoingRetryAt` parks (`42501`, `22023`, `23xxx`).
 * `STALE_EPOCH` is here for the same reason: a send captured at another
 * relationship boundary is refused once and needs a deliberate retry, never a
 * silent rebind to the current boundary.
 */
const BATCH_PARK_CODES: ReadonlySet<string> = new Set([
  "MESSAGE_ID_CONFLICT", "UNSUPPORTED_MESSAGE_TYPE", "INVALID_MESSAGE", "MESSAGE_UNAVAILABLE", "STALE_EPOCH",
]);

/** One entry of a batch response, in the order its item was sent. */
interface BatchOutcome { status: "ACCEPTED" | "REPLAY" | "CONFLICT" | "REFUSED"; code?: string }

/** A claimed row and the captured payload revalidated for the wire. */
interface BatchItem { attempt: OutgoingAttempt; message: HumanMessage }

/** The outcome states a batch answer may report for one item. */
const BATCH_STATUSES: ReadonlySet<unknown> = new Set(["ACCEPTED", "REPLAY", "CONFLICT", "REFUSED"]);

/**
 * True when a prefix actually wrote rows, i.e. moved the applied position.
 *
 * A gate that is not `ready` is not by itself proof of a row: an authority or
 * revision move with nothing new still enters the prefix, which validates one
 * empty page and commits the same position. Publishing a frame for that would
 * bump the revision every consumer re-reads and credit a paint the thread never
 * got. A new stream replays from zero, so any position past zero is rows.
 */
function prefixWroteRows(before: ConversationHead | null, after: ConversationHead): boolean {
  if (after.position === 0) return false;
  return before === null || before.streamId !== after.streamId || after.position > before.position;
}

/**
 * One account/installation lifetime. Session owner MUST close on sign-out/switch.
 * Reuses either canonical durable adapter; never ACKs a fetch or an in-memory copy.
 * No timers/presence/push payloads are treated as message authority.
 */
export function createMessagingSession(identity: MessagingScope, history: MessagingHistory, rpc: MessagingRpc,
  mediaFactory?: MediaTransportFactory, admission?: (signal: AbortSignal) => Promise<void>) {
  const scope = Object.freeze({ accountId: uuid(identity.accountId), deviceId: uuid(identity.deviceId) });
  const controller = new AbortController();
  let flushing: Promise<{ sync: number | null; inFlight: boolean; wrote: boolean }> | null = null;
  let stateTail: Promise<unknown> = Promise.resolve();
  /**
   * The state one flush pass settled. Steps inside that same pass — the reconcile
   * before its SEND, the echo sync after it — read what the pass already applied
   * instead of repeating STATE_ACK/STATE_SYNC, which returned the same unchanged
   * page on every call. A step that runs before the pass's own read still
   * performs the real sync, so ACK-before-apply and the durable cursor order are
   * unchanged.
   */
  let statePass: { synced: boolean } | null = null;
  const assertOpen = () => { if (controller.signal.aborted) throw new Error("Messaging session closed"); };
  const withOutgoingTurn = <T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const key = `norfold-messaging-send:${scope.accountId}:${scope.deviceId}`;
    // The bound starts before the lane is taken, because waiting for the lane is
    // part of the wait a person sees. Bounding only the work inside the turn let
    // an attempt the network never answered keep the exclusive turn — and every
    // later send queued behind it — until a reload. A turn that cannot even
    // reach its work ends here too, but it never attempted its row, so the pass
    // reports that row as still in flight instead of as a refused send.
    const turn = new AbortController();
    const deadline = setTimeout(() => turn.abort(), MESSAGING_REQUEST_DEADLINE_MS);
    // Whether this turn ever reached its work. A turn that expires while it is
    // queued behind another lane never claimed anything, so its failure is not a
    // refused send.
    let started = false;
    // The lane wait answers to this turn and to the session's own lifetime.
    const lane = new AbortController();
    const leave = () => { lane.abort(); };
    controller.signal.addEventListener("abort", leave, { once: true });
    turn.signal.addEventListener("abort", leave, { once: true });
    const run = () => {
      assertOpen();
      if (turn.signal.aborted) throw new Error("Messaging send timed out");
      // From here the turn owns its work: a later abort is a failed attempt, not
      // a turn that never got the lane.
      started = true;
      // The turn's signal reaches every request the work issues, so a read the
      // network never answers ends with the turn instead of holding it.
      return work(turn.signal);
    };
    const settle = <V>(pending: Promise<V>): Promise<V> => pending.catch((error: unknown) => {
      if (!turn.signal.aborted) throw error;
      // Waiting for the lane is part of the wait a person sees, but a window
      // that closes before the lane is granted never attempted the row.
      throw started ? new Error("Messaging send timed out") : new SendLaneExpired();
    }).finally(() => {
      clearTimeout(deadline);
      controller.signal.removeEventListener("abort", leave);
      turn.signal.removeEventListener("abort", leave);
    });
    // Hold the turn from claim through acceptance/failure, even if the durable
    // crash-recovery lease expires while this request is still in flight.
    const locks = globalThis.navigator?.locks;
    if (locks) {
      // `LockManager.request` holds the lock until the callback's own promise
      // settles, but its DOM typing nests that promise inside the result. The
      // await below unwraps one level to the value the caller actually gets, at
      // the same moment the lock is released. A queued request is withdrawn when
      // this turn ends, so an abandoned turn never sends behind the next one.
      const hold = async (manager: NonNullable<typeof locks>): Promise<T> => {
        const value = await manager.request(key, { mode: "exclusive", signal: lane.signal }, run);
        return value;
      };
      return settle(hold(locks));
    }
    const next = (sendTails.get(key) ?? Promise.resolve()).then(run);
    const tail = next.catch(() => undefined);
    sendTails.set(key, tail);
    void tail.then(() => { if (sendTails.get(key) === tail) sendTails.delete(key); });
    return settle(next);
  };
  const prepare = async (signal?: AbortSignal) => {
    assertOpen();
    const ready = admission?.(controller.signal);
    // Enrollment is one shared, idempotent gate; only this caller's wait is
    // bounded. A connection that never completes then cannot hold the send turn
    // or a pass open, and the next attempt simply asks the same gate again.
    if (ready) await (signal ? untilAborted(ready, signal, () => new Error("Messaging request timed out")) : ready);
    assertOpen();
  };
  const mediaUnavailable = () => new Error("Photo could not sync. Try again.");
  /**
   * One attachment that cannot be fetched used to be retried on every wake, so a
   * single 404 turned into a permanent download + log loop. A failure now parks
   * that attachment for five minutes; a person asking again skips the wait.
   */
  const mediaRetryAt = new Map<string, number>();
  const MEDIA_RETRY_COOLDOWN_MS = 5 * 60_000;
  let mediaEpoch = 0, mediaMutationEpoch = 0, mediaPaused = false;
  let mediaController = new AbortController();
  let mediaTransport: ReturnType<typeof createMediaTransport> | undefined;
  let mediaFlushing: Promise<{ wrote: boolean }> | null = null, mediaSyncing: Promise<{ wrote: boolean }> | null = null;
  let mediaDiscoveryRevision = 0, discoveredMediaRevision = 0;
  function mediaContext() {
    assertOpen();
    if (!mediaFactory || mediaPaused) throw mediaUnavailable();
    if (mediaController.signal.aborted) mediaController = new AbortController();
    mediaTransport ??= mediaFactory(scope, mediaController.signal);
    const epoch = mediaEpoch;
    return { transport: mediaTransport, live: () => {
      assertOpen();
      if (epoch !== mediaEpoch || mediaPaused || mediaController.signal.aborted) throw mediaUnavailable();
    } };
  }
  const call = async (action: ChatAction, args: Record<string, unknown> = {}, signal?: AbortSignal,
    deadlineMs = 0) => {
    assertOpen();
    const request = new AbortController();
    // A request the network never answers ends here, not at the browser's
    // discretion: the deadline cancels the transport request and the wait below
    // stops with it, even if that transport ignores the abort. Every exchange
    // carries this bound, not only the SEND; nothing may hold a turn, the state
    // tail or a pass open forever.
    let timedOut = false;
    const bound = deadlineMs > 0 ? deadlineMs : MESSAGING_REQUEST_DEADLINE_MS;
    const timer = setTimeout(() => { timedOut = true; request.abort(); }, bound);
    const closed = () => new Error(timedOut ? "Messaging request timed out" : "Messaging request closed");
    const abort = () => request.abort();
    controller.signal.addEventListener("abort", abort);
    signal?.addEventListener("abort", abort);
    try {
      if (controller.signal.aborted || signal?.aborted) throw new Error("Messaging request closed");
      await prepare(request.signal);
      if (request.signal.aborted) throw closed();
      const value = await untilAborted(rpc({ ...scope, action, args, signal: request.signal }),
        request.signal, closed);
      assertOpen();
      if (request.signal.aborted) throw closed();
      return value;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", abort);
      signal?.removeEventListener("abort", abort);
    }
  };
  /**
   * Settles durable mailbox progress through one bounded cursor per installation
   * and conversation.
   *
   * Every position queued here was reached only after the row naming it was made
   * durable, so nothing is acknowledged before it is applied. The owner keeps the
   * greatest position per conversation and raises them with one device-scoped
   * `ACK_CONVERSATION` call each, never one exchange per row: a caught-up page of
   * a hundred messages is one cursor, and receipts that arrive while a round is
   * out join the next pass of the same owner instead of starting a second one.
   *
   * An ambiguous failure — a dropped reply, a timeout — keeps the same positions
   * queued and retries them as one bulk raise after a backoff. There is no
   * per-row fallback: a server that predates the cursor leaves the rows
   * unacknowledged, the next SYNC redelivers them, and re-persisting one is
   * idempotent. That is the compatibility boundary — the legacy single-row
   * acknowledgement still exists server-side for clients that shipped before this
   * one, but this client never fans a failed settlement out into it. A message can
   * therefore never be lost to a lost acknowledgement.
   */
  const ACK_RETRY_BASE_MS = 500;
  const ACK_RETRY_MAX_MS = 30_000;
  const pendingCursors = new Map<string, number>();
  let settlement: Promise<void> | null = null;
  let settlementRound = 0, settlementRetryAt = 0;
  /** The greatest position seen for one conversation; a lower one cannot undo it. */
  const queueCursor = (conversationId: string, position: number | undefined) => {
    if (position === undefined || !Number.isSafeInteger(position) || position <= 0) return;
    if (position > (pendingCursors.get(conversationId) ?? 0)) pendingCursors.set(conversationId, position);
  };
  const drainSettlement = async (signal?: AbortSignal) => {
    while (pendingCursors.size) {
      if (Date.now() < settlementRetryAt) return;
      assertOpen();
      // One round is a snapshot. A cursor queued while it is out stays for the
      // next pass instead of extending this one.
      const round = [...pendingCursors.entries()];
      pendingCursors.clear();
      try {
        for (const [conversationId, appliedThrough] of round) {
          const settled = await call("ACK_CONVERSATION", { conversationId, appliedThrough }, signal);
          if (typeof settled !== "number" || !Number.isSafeInteger(settled)) throw new Error("Invalid messaging cursor");
        }
        settlementRound = 0; settlementRetryAt = 0;
      } catch (error) {
        if (signal?.aborted || controller.signal.aborted) throw error;
        // Nothing in this round is known to have applied, so the same positions
        // return to the queue and the next attempt sends them again. The server
        // keeps the greatest value, so a partial application is harmless and a
        // duplicate cannot lower or scatter it.
        for (const [conversationId, appliedThrough] of round) queueCursor(conversationId, appliedThrough);
        settlementRound += 1;
        settlementRetryAt = Date.now()
          + Math.min(ACK_RETRY_MAX_MS, ACK_RETRY_BASE_MS * 2 ** Math.min(settlementRound - 1, 6));
        return;
      }
    }
  };
  const settleAcks = async (signal?: AbortSignal) => {
    while (pendingCursors.size && Date.now() >= settlementRetryAt) {
      // Join the round already in flight; a caller never starts a second one.
      while (settlement) await settlement;
      if (!pendingCursors.size || Date.now() < settlementRetryAt) break;
      const run = drainSettlement(signal);
      settlement = run;
      try { await run; } finally { if (settlement === run) settlement = null; }
    }
  };
  // Abort in-flight media work without pausing it: the next attempt builds a
  // fresh transport, but any response already in flight can no longer commit.
  const abortMediaWork = () => {
    mediaEpoch++; mediaController.abort(); mediaTransport = undefined;
  };
  // A conversation that leaves CONNECTED invalidates media authority even when
  // the change arrived from another device. Tracked per session lifetime.
  const connectedConversations = new Set<string>();
  // Invalidate at user intent, before the network await. No late media attempt
  // may resume through an end/block/erase, even if that mutation itself fails.
  const withMediaMutation = async <T>(work: () => Promise<T>): Promise<T> => {
    assertOpen(); mediaEpoch++; mediaMutationEpoch++; mediaPaused = true;
    mediaController.abort(); mediaTransport = undefined;
    return work();
  };
  const mediaMutation = (action: ChatAction, args: Record<string, unknown>) =>
    withMediaMutation(() => call(action, args));
  // The cached projection is the boundary the user saw when they acted. A send
  // or accept binds to it durably, so the server can refuse intent that outlived
  // the request/connection it was composed in. One conversation is read by id:
  // deriving that one epoch from the account-wide summary list would put every
  // other conversation, message and outbox row on the commit's critical path.
  const observedEpoch = (conversationId: string): Promise<string | undefined> =>
    history.getConversationEpoch(conversationId);
  const syncState = (reusePassState = false, signal?: AbortSignal): Promise<void> => {
    const pass = statePass;
    // A closed session is refused before anything is dispatched, settled or not.
    if (reusePassState && pass?.synced) return Promise.resolve().then(assertOpen);
    const run = async () => {
      assertOpen();
      // The pass may have settled state while this call waited for the tail.
      if (reusePassState && pass?.synced) return;
      let cursor = await history.getStateCursor();
      // Retry an ACK lost after a prior local commit. It acknowledges a cursor
      // already applied, so it does not gate the page below: it runs beside the
      // read instead of in front of it. The server keeps the greatest
      // acknowledged sequence, so a page ACK that overtakes it is safe.
      const retried = cursor ? call("STATE_ACK", { ...cursor }, signal) : null;
      const observed = retried ? retried.then(() => null, (failure: unknown) => failure) : null;
      let acknowledged = false;
      try {
        for (let page = 0; page < 100; page++) {
          const response = await call("STATE_SYNC", { afterSequence: cursor?.sequence ?? 0 }, signal);
          if (!Array.isArray(response) || response.length > 100) throw new Error("Invalid messaging state batch");
          const envelopes = response.map((entry) => copyStateEnvelope(object(entry) as unknown as StateChangeEnvelope, scope));
          let previous = cursor?.sequence ?? 0;
          for (const envelope of envelopes) {
            if (envelope.change.sequence <= previous) throw new Error("Invalid messaging state order");
            previous = envelope.change.sequence;
          }
          let latest = cursor;
          for (const envelope of envelopes) {
            assertOpen();
            latest = await history.applyStateChange(envelope);
            assertOpen();
          }
          cursor = latest;
          // One acknowledgement for the page: the server keeps only the greatest
          // sequence, every row above was applied durably first, and a lost ACK is
          // replayed idempotently. Per-envelope ACKs made one page N round trips.
          if (envelopes.length && cursor) { await call("STATE_ACK", { ...cursor }, signal); acknowledged = true; }
          if (envelopes.length < 100) {
            // A failed lost-ACK retry is this pass's failure only when no page ACK
            // above already covered that sequence. When one did, the retry keeps
            // running under its own bound and needs no further wait.
            if (observed && !acknowledged) {
              const failure = await observed;
              if (failure) throw failure;
            }
            if (pass) pass.synced = true;
            return;
          }
        }
        throw new Error("Message state sync is incomplete. Try again.");
      } catch (error) {
        // The parallel retry is already observed; never leave it floating.
        if (observed) await observed;
        throw error;
      }
    };
    const next = stateTail.then(run);
    stateTail = next.catch(() => undefined);
    return next;
  };
  const sync = async (onRestore?: (missing: number) => void, reusePassState = false,
    signal?: AbortSignal) => {
    await syncState(reusePassState, signal);
    const response = await call("SYNC", {}, signal);
    if (!Array.isArray(response) || response.length > 100) throw new Error("Invalid messaging batch");
    // Reject a malformed batch before applying any of its entries.
    const envelopes = response.map((entry) => mailbox(entry, scope));
    if (onRestore && envelopes.length > 10) {
      const existing = new Set((await history.exportSnapshot()).messages.map(message => message.id));
      assertOpen();
      onRestore(new Set(envelopes.filter(envelope => !existing.has(envelope.event.message.id)).map(envelope => envelope.event.message.id)).size);
    }
    for (const envelope of envelopes) {
      assertOpen();
      // Persist first; the cursor below only ever names a row this loop already
      // made durable. The server reports the position when it has one — a peer
      // photo still waiting to become visible has none — and a page that reports
      // none simply stays unacknowledged and is redelivered.
      await history.persistInbound(envelope);
      queueCursor(envelope.event.message.conversationId, envelope.position);
      if ((envelope.event.message.messageType === "MEDIA" || envelope.event.message.messageType === "VOICE")
        && envelope.event.message.authorId !== scope.accountId) mediaDiscoveryRevision++;
    }
    await settleAcks(signal);
    return envelopes.length;
  };
  /**
   * The last head this installation observed for conversations it read. A head
   * is not a checkpoint — nothing about it is durable, and only the server can
   * say whether it still describes the conversation — but it is the token a
   * SEND needs, so a submit that races the pass which observes it does not have
   * to put a second HEAD on the wire. A head an intervening publication
   * superseded is refused and repaired exactly like a stale checkpoint: one
   * fresh HEAD, one retry.
   */
  const observedHeads = new Map<string, ConversationHead>();
  const observedHead = (id: string) => observedHeads.get(id) ?? null;
  const readHead = async (id: string, deadlineMs = MESSAGING_REQUEST_DEADLINE_MS, signal?: AbortSignal) => {
    const head = copyConversationHead(await call("HEAD", { conversationId: id }, signal, deadlineMs));
    if (head.accountId !== scope.accountId || head.conversationId !== id) throw new Error("Invalid conversation scope");
    observedHeads.set(id, head);
    return head;
  };
  const reconcileConversation = async (conversationId: string, onGate?: (gate: ConversationGate) => void,
    reusePassState = false, signal?: AbortSignal, deferAcks = false, follow = false):
    Promise<{ head: ConversationHead; settleAcks: () => Promise<void>; applied: boolean }> => {
    const id = uuid(conversationId);
    /**
     * The page a targeted wake can ask for without reading HEAD first.
     *
     * The durable checkpoint is the position this installation applied, so the
     * server can name both the current head and the next bounded page in one
     * exchange. Nothing here accepts a caller-supplied target: the head is the
     * one the server computed under the same membership and device admission
     * checks as HEAD. Null means the fast path is not usable and the ordinary
     * reconcile below must run unchanged: no finished prefix, a response that
     * is not a well-formed follow page, or a refusal the ordinary path is
     * defined to repair. A transport failure is not turned into a second
     * attempt.
     */
    const followPage = async (conversation: string):
      Promise<{ checkpoint: ConversationHead; head: ConversationHead; page: unknown } | null> => {
      const checkpoint = await history.getConversationCheckpoint(conversation); assertOpen();
      if (!checkpoint) return null;
      let response: unknown;
      try {
        response = await call("CONVERSATION_FOLLOW",
          { conversationId: conversation, afterPosition: checkpoint.position }, signal, MESSAGING_REQUEST_DEADLINE_MS);
      } catch (error) {
        const code = errorCode(error);
        if (code === "40001" || code === "22023") return null;
        throw error;
      }
      let head: ConversationHead, row: Record<string, unknown>;
      try {
        row = object(response);
        head = copyConversationHead(row.head);
      } catch { return null; }
      // `hasMore` is the server's computation from the position the page
      // actually reached, so a page that stopped short of the head must say so
      // and one that reached the head must not claim more. A response that
      // disagrees did not honour the cap this client validates against, and the
      // ordinary path re-reads it.
      if (typeof row.throughPosition !== "number" || typeof row.hasMore !== "boolean"
        || row.hasMore !== (row.throughPosition !== head.position)) return null;
      return { checkpoint, head, page: response };
    };
    if (follow) {
      const fast = await followPage(id);
      if (fast) {
        // The ordinary path below reports every gate it assesses and then
        // applies the prefix for all of them except `ready`; `integrity` is its
        // only refusal. A follow page is the page that path would have served
        // for the same head, so it is judged on the same terms: a replay gap and
        // a pending state change apply, while an inconsistent prefix, or an
        // authority verdict that a participant-view revision move does not
        // explain, falls through to the unchanged reads below. A revision move
        // alone applies, because the ordinary path reports it and then applies
        // the prefix anyway.
        const gate = assessConversationHead(fast.checkpoint, fast.head);
        const applies = (verdict: ConversationGate) => verdict.mode !== "blocking"
          || verdict.reason === "gap" || verdict.reason === "state";
        const revisionOnly = gate.mode === "blocking" && gate.reason === "authority"
          ? assessConversationHead({ ...fast.checkpoint, revision: fast.head.revision }, fast.head) : null;
        if (revisionOnly ? applies(revisionOnly) : applies(gate)) {
          onGate?.(gate);
          if (gate.mode === "ready") return { head: fast.head, settleAcks: () => Promise.resolve(), applied: false };
          // The page is validated against the server-named head exactly like an
          // ordinary CONVERSATION_SYNC page, so a non-contiguous page applies
          // no row and falls through below. One that did not reach the head
          // continues with the ordinary action from that same head.
          let served = false, settled: ConversationHead | null = null;
          try {
            settled = await applyConversationPrefix(scope, history, fast.head,
              (target, after) => {
                if (!served && after === fast.checkpoint.position) { served = true; return Promise.resolve(fast.page); }
                return call("CONVERSATION_SYNC", { head: target, afterPosition: after }, signal);
              },
              assertOpen, () => { mediaDiscoveryRevision++; });
          } catch { settled = null; }
          if (settled) {
            assertOpen(); onGate?.({ mode: "ready", missing: 0 });
            queueCursor(id, settled.position);
            const settle = () => settleAcks(signal);
            if (!deferAcks) await settle();
            return { head: settled, settleAcks: deferAcks ? settle : () => Promise.resolve(),
              applied: prefixWroteRows(fast.checkpoint, settled) };
          }
        }
      }
    }
    // The state page and the head are independent reads: the page advances the
    // durable cursor the prefix needs, and the head only names the range to
    // fetch. Issuing them together removes one serial round trip from every
    // wake; the prefix below still waits for both. Surviving-account
    // suppression still precedes thread repair, because the prefix runs after
    // `syncState` has applied the state this check depends on.
    const [, head] = await Promise.all([
      syncState(reusePassState, signal),
      readHead(id, MESSAGING_REQUEST_DEADLINE_MS, signal),
    ]);
    assertOpen();
    const checkpoint = await history.getConversationCheckpoint(id); assertOpen();
    const gate = assessConversationHead(checkpoint, head);
    onGate?.(gate);
    if (gate.mode === "ready") return { head, settleAcks: () => Promise.resolve(), applied: false };
    if (gate.mode === "blocking" && gate.reason === "integrity") throw new Error("Conversation progress could not be verified");
    const settled = await applyConversationPrefix(scope, history, head,
      (target, afterPosition) => call("CONVERSATION_SYNC", { head: target, afterPosition }, signal),
      assertOpen, () => { mediaDiscoveryRevision++; });
    assertOpen(); onGate?.({ mode: "ready", missing: 0 });
    // The prefix committed every row it applied, so its final position is exactly
    // the cursor for them. Queueing is local: a caller that paints first hands the
    // drain to the settlement owner without paying a round trip here, and a pass
    // settles once after all of its turns.
    queueCursor(id, settled.position);
    const settle = () => settleAcks(signal);
    if (!deferAcks) await settle();
    return { head: settled, settleAcks: deferAcks ? settle : () => Promise.resolve(),
      applied: prefixWroteRows(checkpoint, settled) };
  };
  const refreshConversations = async (): Promise<ConversationProjection[]> => {
    const mutationEpochAtStart = mediaMutationEpoch;
    let authorityLost = false;
    const projections: ConversationProjection[] = [];
    let afterId: string | null = null;
    // Bounded per refresh; an incomplete page set is not presented as current.
    for (let page = 0; page < 100; page++) {
      const response = await call("VIEWS", { afterId });
      if (!Array.isArray(response) || response.length > 100) throw new Error("Invalid conversation batch");
      const batch = response.map((entry) => copyConversationProjection(object(entry) as unknown as ConversationProjection));
      let previous: string | null = afterId;
      for (const projection of batch) {
        if (projection.peerId === scope.accountId || (previous !== null && projection.conversationId <= previous)) {
          throw new Error("Invalid conversation scope or ordering");
        }
        previous = projection.conversationId;
      }
      // A connection that ended anywhere — own device, counterpart, or a block
      // boundary — invalidates pending media work before any of it can commit.
      for (const projection of batch) {
        if (projection.mode === "CONNECTED") connectedConversations.add(projection.conversationId);
        else if (connectedConversations.delete(projection.conversationId)) authorityLost = true;
      }
      if (authorityLost) abortMediaWork();
      // Validate the whole page before persisting any row, and scope-fence each
      // write so late results cannot repopulate a signed-out account's UI.
      for (const projection of batch) {
        assertOpen();
        await history.cacheConversation(projection);
        assertOpen();
      }
      projections.push(...batch);
      if (batch.length < 100) {
        // Resume media only when no user mutation overlapped this fetch; the
        // fetched projections would otherwise describe a boundary that no longer
        // holds. An authority abort alone still permits a fresh attempt.
        if (mediaMutationEpoch === mutationEpochAtStart) mediaPaused = false;
        return projections;
      }
      const last = batch[batch.length - 1];
      if (!last) throw new Error("Invalid conversation page");
      afterId = last.conversationId;
    }
    throw new Error("Conversation sync is incomplete. Try again.");
  };
  /**
   * The captured payload of one claimed row, revalidated against the durable
   * record it names. The background pass and the submit lane both send through
   * this, so a row reaches the wire identically whichever lane moves it.
   */
  const outbound = async (attempt: OutgoingAttempt) => {
    const kind = attempt.message.messageType;
    if (!kind) throw new Error("Message classification unavailable");
    const hasMedia = kind === "MEDIA" || kind === "VOICE";
    // A captured report context or location keeps its own classification; a
    // retry must never recast it to plain text.
    const message = hasMedia ? copyMediaMessage(attempt.message)
      : kind === "LOCATION" ? copyLocationMessage(attempt.message)
        : attempt.message.contextReportId ? copyContextMessage(attempt.message) : copyMessage(attempt.message);
    if (hasMedia) {
      mediaContext().live();
      const attachments = await history.listMedia(message.conversationId);
      if (!attachments.some((row) => row.messageId === message.id)) throw new Error("Attachment unavailable");
    }
    if (message.authorId !== scope.accountId) throw new Error("Invalid messaging author");
    return { kind, message, hasMedia };
  };
  /**
   * A local erase can win after the claim, removing both parent visibility and
   * attachment metadata. Never downgrade its captured caption to TEXT.
   *
   * Pure: the caller supplies the row its own claim turn already re-read, so
   * this check never becomes a second history turn between claim and SEND.
   */
  const assertStillPending = (message: HumanMessage, live: StoredHumanMessage | null) => {
    if (!live || live.server || live.unsentAt !== undefined || live.messageType !== message.messageType
      || live.contextReportId !== message.contextReportId
      || live.replyToId !== message.replyToId
      || JSON.stringify(live.location ?? null) !== JSON.stringify(message.location ?? null)) {
      throw new Error("Message is no longer pending");
    }
  };
  const sendWire = (kind: MessageType, message: HumanMessage, attempt: OutgoingAttempt,
    expectedHead: ConversationHead) => ({
    conversationId: message.conversationId, recipientId: message.recipientId,
    messageId: message.id, body: message.body,
    expectedHead,
    ...(kind !== "TEXT" ? { messageType: kind } : {}),
    ...(message.contextReportId ? { contextReportId: message.contextReportId } : {}),
    ...(message.replyToId ? { replyToId: message.replyToId } : {}),
    ...(message.location ? { location: message.location } : {}),
    // The instant the user composed it, so a receiver's transcript and
    // photo-run detector do not depend on delivery latency.
    ...(message.createdAt !== undefined && message.createdAt > 0 ? { createdAt: message.createdAt } : {}),
    // Absent for a pre-v8 queued row: the server refuses it rather than
    // letting this client re-bind an old send to a newer boundary.
    ...(attempt.expectedEpoch ? { expectedEpoch: attempt.expectedEpoch } : {}),
  });
  const dispatch = async (kind: MessageType, message: HumanMessage, hasMedia: boolean,
    attempt: OutgoingAttempt, expectedHead: ConversationHead,
    claimed: StoredHumanMessage | null | undefined = undefined, signal?: AbortSignal) => {
    const send = async (head: ConversationHead, live: StoredHumanMessage | null) => {
      assertStillPending(message, live);
      if (hasMedia) mediaContext().live();
      const accepted = await call("SEND", sendWire(kind, message, attempt, head), signal,
        MESSAGING_SEND_DEADLINE_MS);
      if (accepted !== message.id) throw new Error("Invalid messaging acknowledgement");
    };
    const live = claimed === undefined ? await history.getMessage(message.id) : claimed;
    assertOpen();
    if (live?.server) return;
    try {
      await send(expectedHead, live);
    } catch (error) {
      if (errorCode(error) !== "40001") throw error;
      // One repair per send, not per lease. A failed refetch or retry must not
      // leave a cooldown that lets another pass reopen the same repair budget.
      try {
        const fresh = await readHead(message.conversationId, MESSAGING_SEND_DEADLINE_MS, signal);
        const pending = await history.getMessage(message.id);
        assertOpen();
        if (pending?.server) return;
        await send(fresh, pending);
      } catch (retryError) {
        throw new SendRepairFailed(retryError);
      }
    }
  };
  const failAttempt = async (attempt: OutgoingAttempt, error: unknown): Promise<never> => {
    await history.failOutgoing(attempt, outgoingRetryAt(error, attempt.attempt));
    throw error instanceof SendRepairFailed ? error.error : error;
  };
  /**
   * One failed batch: every row it holds that has not already settled is
   * classified by the same rule a failed single SEND uses, so a permanent code
   * parks and everything else backs off. No row is lost and none is reordered.
   */
  const failBatch = async (run: OutgoingAttempt[], error: unknown): Promise<never> => {
    for (const attempt of run) await history.failOutgoing(attempt, outgoingRetryAt(error, attempt.attempt));
    throw error instanceof SendRepairFailed ? error.error : error;
  };
  /**
   * The wire payload of one batch item: the captured fields a single SEND would
   * carry. A batch carries plain text only, so the classification is omitted and
   * the server's TEXT default applies exactly as it does for one message.
   */
  const batchWire = (message: HumanMessage) => ({
    messageId: message.id, body: message.body,
    ...(message.contextReportId ? { contextReportId: message.contextReportId } : {}),
    ...(message.replyToId ? { replyToId: message.replyToId } : {}),
    ...(message.createdAt !== undefined && message.createdAt > 0 ? { createdAt: message.createdAt } : {}),
  });
  /**
   * One batch response, validated against the exact rows that were sent. The
   * server answers once per item, in input order; an answer that does not line
   * up with the ids and order this client sent is applied to no entry at all.
   */
  const batchOutcomes = (value: Record<string, unknown>, items: BatchItem[]): BatchOutcome[] => {
    const outcomes = value.outcomes;
    if (!Array.isArray(outcomes) || outcomes.length !== items.length) throw new Error("Invalid messaging batch response");
    return outcomes.map((entry, index) => {
      const outcome = object(entry), code = outcome.code;
      if (outcome.messageId !== items[index]!.message.id
        || !BATCH_STATUSES.has(outcome.status)
        || (code !== undefined && typeof code !== "string")) throw new Error("Invalid messaging batch response");
      return { status: outcome.status as BatchOutcome["status"], ...(typeof code === "string" ? { code } : {}) };
    });
  };
  /**
   * The head a refused batch is retried against: the one the server disclosed
   * with the refusal, validated to this account and conversation. Nothing
   * committed, so no checkpoint moves here.
   */
  const batchHead = (value: Record<string, unknown>, conversationId: string) => {
    const head = copyConversationHead(value.head);
    if (head.accountId !== scope.accountId || head.conversationId !== conversationId) {
      throw new Error("Invalid conversation scope");
    }
    return head;
  };
  /**
   * The run of ready rows that travels with `first`.
   *
   * Only rows captured at the boundary this device just reconciled can share a
   * batch: the call names one epoch, and a row captured at another boundary must
   * still be attempted alone so the server's refusal parks it exactly as one
   * refused SEND parks it. After that the run is this conversation's ready rows
   * in enqueue order, ending at the first row that is not plain text, sits at
   * another boundary, is still cooling down, or would take the call past the
   * item or character budget. Nothing is split, reordered or skipped.
   */
  const claimBatch = async (first: OutgoingAttempt, head: ConversationHead): Promise<OutgoingAttempt[]> => {
    if (first.message.messageType !== "TEXT" || first.expectedEpoch !== head.epoch) return [first];
    const conversationId = first.message.conversationId;
    const entries = new Map((await history.listOutbox()).map((entry) => [entry.messageId, entry]));
    // A lone ready row is the common single send: it takes the per-message path
    // without reading the conversation's transcript to order a run of one.
    const live = [...entries.values()].filter((entry) => !entry.accepted && !entry.parked
      && entry.status !== "NEEDS_REVIEW");
    if (live.length < 2) return [first];
    const ready = (await history.listMessages(conversationId))
      .filter((message) => !message.server && entries.has(message.id));
    const run: string[] = [];
    let items = 1, units = first.message.body.length, after = false;
    for (const message of ready) {
      if (message.id === first.message.id) { after = true; continue; }
      if (!after) continue;
      const entry = entries.get(message.id)!;
      // An accepted or parked row is settled/terminal: it never needs this lane
      // and never holds it, exactly as the single claim passes it.
      if (entry.accepted || entry.parked) continue;
      if (message.messageType !== "TEXT" || entry.expectedEpoch !== head.epoch) break;
      if (entry.nextAttemptAt !== undefined && entry.nextAttemptAt > Date.now()) break;
      if (items >= BATCH_MAX_ITEMS || units + message.body.length > BATCH_MAX_BODY_UNITS) break;
      items += 1; units += message.body.length;
      run.push(message.id);
    }
    if (!run.length) return [first];
    return [first, ...await history.claimOutgoingRun(conversationId, run, first.token)];
  };
  /**
   * Sends one claimed run as a single SEND_BATCH and settles every entry by its
   * own outcome.
   *
   * Accepted and replayed are the same settled state a successful SEND
   * produces; a permanent refusal parks that one row; a stale head gets the same
   * repair a refused SEND gets — one fresh head from the refusal, one retry,
   * then park — and anything else is the caller's to back off with the existing
   * classification. A row the server already holds is not sent again.
   */
  const sendBatch = async (run: OutgoingAttempt[], expectedHead: ConversationHead,
    signal?: AbortSignal) => {
    const conversationId = run[0]!.message.conversationId, recipientId = run[0]!.message.recipientId;
    const epoch = run[0]!.expectedEpoch;
    // Recovery first checks authoritative history: a lost HTTP reply must not
    // resend a message the prefix already settled. A first attempt has no lost
    // reply to recover, so it skips that read.
    const unavailable: ConversationUnavailable[] = run.some((attempt) => attempt.attempt > 1)
      ? await history.listConversationUnavailable(conversationId) : [];
    const travelling: BatchItem[] = [];
    for (const attempt of run) {
      const live = await history.getMessage(attempt.message.id);
      assertOpen();
      const settled = live?.server !== undefined || (attempt.attempt > 1 && unavailable.some((entry) =>
        entry.streamId === expectedHead.streamId && entry.sourceId === attempt.message.id
          && entry.messageId === attempt.message.id && entry.position <= expectedHead.position));
      if (settled) { await history.markOutgoingAccepted(attempt); continue; }
      const { kind, message, hasMedia } = await outbound(attempt);
      // Media keeps its own path: only a plain text row can share a batch call.
      if (kind !== "TEXT" || hasMedia) throw new Error("Invalid messaging batch");
      assertStillPending(message, live);
      if (message.conversationId !== conversationId || message.recipientId !== recipientId
        || attempt.expectedEpoch !== epoch) throw new Error("Invalid messaging batch");
      travelling.push({ attempt, message });
    }
    let head = expectedHead, pending = travelling, repairs = 0;
    while (pending.length) {
      const value = object(await call("SEND_BATCH", {
        conversationId, recipientId, messages: pending.map((item) => batchWire(item.message)),
        expectedHead: head,
        ...(pending[0]!.attempt.expectedEpoch ? { expectedEpoch: pending[0]!.attempt.expectedEpoch } : {}),
      }, signal, MESSAGING_SEND_DEADLINE_MS));
      const outcomes = batchOutcomes(value, pending), stale: BatchItem[] = [];
      for (let index = 0; index < pending.length; index++) {
        const attempt = pending[index]!.attempt, outcome = outcomes[index]!;
        if (outcome.status === "ACCEPTED" || outcome.status === "REPLAY") {
          await history.markOutgoingAccepted(attempt); continue;
        }
        if (outcome.status === "REFUSED" && outcome.code === "STALE_HEAD") { stale.push(pending[index]!); continue; }
        if (outcome.status === "CONFLICT" || (outcome.code !== undefined && BATCH_PARK_CODES.has(outcome.code))) {
          await history.failOutgoing(attempt, null); continue;
        }
        throw new Error("Invalid messaging batch response");
      }
      if (!stale.length) return;
      // The refused batch committed nothing that was not already replayed, so
      // the disclosed head is the whole repair. A second refusal parks instead
      // of retrying the same boundary again, exactly as a repeated stale SEND
      // does.
      if (repairs++ > 0) throw new SendRepairFailed(new Error("Conversation changed"));
      head = batchHead(value, conversationId);
      pending = [];
      for (const item of stale) {
        const live = await history.getMessage(item.attempt.message.id);
        assertOpen();
        // A row whose echo landed while the batch was refused is already settled.
        if (live?.server) { await history.markOutgoingAccepted(item.attempt); continue; }
        // The retry is a second wire attempt: it revalidates the row exactly as
        // the single-send repair does before re-sending it.
        assertStillPending(item.message, live);
        pending.push(item);
      }
    }
  };
  /**
   * Moves the durable outbox and settles its echoes.
   *
   * `sync` is the number of mailbox envelopes this pass itself settled, or
   * `null` when nothing was queued and therefore no mailbox read happened. A
   * caller that would otherwise run its own sync immediately after this pass uses
   * that to avoid repeating the read it just performed.
   *
   * `inFlight` says a row was left to a lane that is still attempting it. That is
   * not this pass's failure, but the caller still has to keep its retry armed in
   * case that attempt dies before its claim lease lapses.
   *
   * `wrote` says this pass entered the outbox at all. A settled echo can finish
   * with no mailbox count, so `sync` alone cannot tell a caller whether a message
   * or outbox row may have moved; this is a conservative upper bound, never a
   * claim that a row definitely did.
   */
  const flush = (): Promise<{ sync: number | null; inFlight: boolean; wrote: boolean }> => {
    if (flushing) return flushing;
    const run = async () => {
      assertOpen();
      // With nothing queued this pass has no send to settle. Flush exists to move
      // the outbox and persist its echoes, so the caller's mailbox read is this
      // pass's state read: repeating it here was two round trips that always
      // returned the same unchanged page.
      if (!(await history.listOutbox()).length) return { sync: null, inFlight: false, wrote: false };
      statePass = { synced: false };
      let settled: number | null = null;
      await syncState();
      try {
        while (true) {
          const processed = await withOutgoingTurn(async (signal) => {
            const first = await history.claimNextOutgoing(undefined, true);
            if (!first) return false;
            // Every row this turn holds. A failed batch classifies the whole run;
            // a single row keeps exactly the per-message path below.
            let batch: OutgoingAttempt[] = [first];
            try {
              const { head: expectedHead } = await reconcileConversation(
                first.message.conversationId, undefined, true, signal, true);
              // The prefix rows are durable and their cursor is queued. The pass
              // settles once after all of its turns instead of paying a round trip
              // before the next batch; queueing is local and never a round trip.
              batch = await claimBatch(first, expectedHead);
              if (batch.length > 1) {
                await sendBatch(batch, expectedHead, signal);
                return true;
              }
              // Recovery first checks authoritative history: a lost HTTP reply
              // must not resend a message the prefix already settled.
              const unavailable = first.attempt > 1
                && (await history.listConversationUnavailable(first.message.conversationId))
                  .some((entry) => entry.streamId === expectedHead.streamId && entry.sourceId === first.message.id
                    && entry.messageId === first.message.id
                    && entry.position <= expectedHead.position);
              const live = await history.getMessage(first.message.id);
              if (!live?.server && !unavailable) {
                const { kind, message, hasMedia } = await outbound(first);
                await dispatch(kind, message, hasMedia, first, expectedHead, hasMedia ? undefined : live, signal);
              }
            } catch (error) {
              // Budget: one failed send per pass — for a batch, the rows it held.
              // A later wake can progress past a parked row without pushing this
              // whole burst through a refusal.
              return batch.length > 1 ? failBatch(batch, error) : failAttempt(first, error);
            }
            await history.markOutgoingAccepted(first);
            return true;
          });
          if (!processed) break;
        }
      } catch (error) {
        // A turn that expired before the lane was granted never reached its
        // work, so nothing was claimed and its row is exactly as queued. The
        // caller keeps its retry armed for it instead of publishing a send
        // failure for a message this pass never attempted. Any row an earlier
        // turn already accepted is settled by the caller's own read, which a
        // `null` count asks it to perform.
        if (!(error instanceof SendLaneExpired)) throw error;
        return { sync: settled, inFlight: true, wrote: true };
      }
      // Echo persistence, not the HTTP result, removes the durable outbox entry.
      // Every turn is dispatched before this pass reads its echoes, so a burst of
      // N sends pays one settlement read instead of one per send, and the next
      // batch never queues behind the previous batch's mailbox round trip. A row
      // the server already accepted is skipped by the claim above, so deferring
      // the echo cannot resend one; a lost acknowledgement is redelivered by the
      // next SYNC. A prior HTTP send can succeed before persistence/ACK fails, so
      // its mailbox is retried even while its durable lease remains active.
      const remaining = await history.listOutbox();
      if (remaining.length > 0) settled = await sync(undefined, true);
      // No echo page is due, but the turns may have queued prefix receipts.
      else await settleAcks();
      // A pass reports a row it could not send only when no attempt is going to
      // settle it: a cooldown, or a claim lease that lapsed with the attempt that
      // took it. A live lease belongs to a lane still inside its own bounded
      // exchange — the submit lane no longer waits for this pass's turn — so that
      // row is returned as in flight instead. An early wake cancels the runtime's
      // previous retry timer, and the caller re-arms it from this flag without
      // publishing a send that is on the wire as a send that failed.
      const after = remaining.length > 0 ? await history.listOutbox() : remaining;
      if (after.some(outgoingNeedsWake)) throw new Error("Some messages could not send. Try again.");
      return { sync: settled, inFlight: after.some(outgoingInFlight), wrote: true };
    };
    // The pass's state scope ends with it, on success or failure. `flushing`
    // stays set until here, so no second pass can own it.
    flushing = run().finally(() => { flushing = null; statePass = null; });
    return flushing;
  };
  /**
   * The submit lane: dispatch one user send that is already durable.
   *
   * A submit otherwise waits for a whole refresh pass — projections, the active
   * thread and any pass already running — before its SEND is even attempted.
   * This lane claims the same durable row, builds the same wire payload and
   * sends it with the head this device already applied — or, while its first
   * prefix is still out, with the head this session already observed — instead
   * of paying a fresh HEAD first.
   * Everything that keeps the row safe is unchanged: the client identity, the
   * captured boundary, the claim lease and echo settlement. A row this lane does
   * not settle stays queued for the next background pass.
   *
   * The claim, the row's visibility and the checkpoint are ONE history turn, so a
   * queued thread read cannot sit between them and the SEND. After the server
   * accepts, the row is marked accepted (still awaiting its authoritative echo),
   * so the bubble can stop saying "Sending…" without inventing a server identity.
   *
   * That claim is also the whole turn. `claimSubmitted` takes the adapter's
   * crash-recovery lease, which lasts a minute — far longer than this exchange's
   * 20-second deadline plus the caller's grace — so no other lane can claim this
   * row while the attempt is in flight. Taking the pass's outgoing lock as well
   * would only queue the person's send behind a pass that is reconciling,
   * refreshing or heart-beating: a read already on the wire must never delay the
   * SEND.
   *
   * `"queued"` says the lane has nothing to send but the row is still waiting:
   * the owner must ask its retry schedule for another attempt instead of letting
   * a durable send wait for an unrelated wake. `"done"` covers every row the
   * lane has no further part in — dispatched, already settled, parked or
   * quarantined for a deliberate retry.
   */
  const sendNow = async (conversationId: string, messageId: string): Promise<"done" | "queued"> => {
    assertOpen();
    const conversation = uuid(conversationId), id = uuid(messageId);
    // Retried/crash-recovered rows must reconcile before sending. The submit
    // lane only moves a new row that is first in its conversation.
    const claim = await history.claimSubmitted(id, true);
    assertOpen();
    if (!claim) {
      // A refused claim takes no lease, so the row is exactly as it was
      // queued. Report that instead of returning silently: an earlier send in
      // this conversation can hold the row behind it for far longer than the
      // pass that follows this submit.
      const queued = (await history.listOutbox()).some((row) => row.messageId === id
        && !row.accepted && !row.parked && row.status !== "NEEDS_REVIEW");
      assertOpen();
      return queued ? "queued" : "done";
    }
    const { attempt } = claim;
    try {
      const { kind, message, hasMedia } = await outbound(attempt);
      if (message.conversationId !== conversation) throw new Error("Invalid messaging conversation");
      const expectedHead = claim.checkpoint ?? observedHead(conversation)
        ?? await readHead(conversation, MESSAGING_SEND_DEADLINE_MS);
      await dispatch(kind, message, hasMedia, attempt, expectedHead, claim.message);
    } catch (error) {
      return failAttempt(attempt, error);
    }
    await history.markOutgoingAccepted(attempt);
    return "done";
  };

  /**
   * Moves queued attachment uploads, bounded to ten per wake.
   *
   * `wrote` is a conservative upper bound: `false` only when the queue offered
   * no claimable attachment at all, so this call cannot have moved a message row
   * or a conversation preview. Claiming an upload reports `true` before it
   * settles — a settle can move the message it belongs to — while the ordinary
   * wake with nothing queued must stay free of a summary re-read.
   */
  const flushMedia = (): Promise<{ wrote: boolean }> => {
    if (mediaFlushing) return mediaFlushing;
    const run = async (): Promise<{ wrote: boolean }> => {
      const context = mediaContext();
      // Failed work returns to its durable queue, but never spins on the same
      // failed claim in one wake. Existing runtime signals provide retries.
      let wrote = false, refused: unknown;
      // One refused photo must not starve the rest of the batch: a batch of
      // several photos is claimed oldest-first, and the photo that just failed
      // sorts behind the untouched ones, so every claim still gets its turn
      // before this wake reports the failure.
      const refusedIds = new Set<string>();
      for (let item = 0; item < 10; item++) {
        context.live();
        const attempt = await history.claimNextMediaUpload();
        if (!attempt) break;
        // The claim itself is a write: the attachment now carries this wake's
        // lease, and its settle can change the message row the summaries read.
        wrote = true;
        if (refusedIds.has(attempt.attachmentId)) {
          // Only this refused row is claimable again: release the claim and end
          // the wake instead of retrying the same failure ten times.
          await history.failMediaUpload(attempt).catch(() => undefined);
          break;
        }
        try {
          context.live();
          const parent = await history.getMessage(attempt.messageId);
          if (!parent?.server || parent.unsentAt !== undefined) throw mediaUnavailable();
          const rows = await history.listMedia(parent.conversationId);
          const row = rows.find((value) => value.id === attempt.attachmentId);
          if (!row || row.state !== "UPLOADING" || row.token !== attempt.token || row.attempts !== attempt.attempt
            || row.messageId !== attempt.messageId || row.sha256 !== attempt.sha256) throw mediaUnavailable();
          const bytes = await history.readMedia(row.id);
          context.live();
          if (!bytes) throw mediaUnavailable();
          await context.transport.upload(row, bytes);
          context.live();
          await history.completeMediaUpload(attempt);
        } catch (error) {
          // A stale failure cannot overwrite a reconciled delivery or newer lease.
          refusedIds.add(attempt.attachmentId);
          refused ??= error;
          await history.failMediaUpload(attempt).catch(() => undefined);
        }
      }
      if (refused !== undefined) throw refused;
      return { wrote };
    };
    mediaFlushing = run().finally(() => { mediaFlushing = null; });
    return mediaFlushing;
  };

  async function receiveMedia(metadata: MediaMetadata, context: ReturnType<typeof mediaContext>): Promise<void> {
    context.live();
    const parent = await history.getMessage(metadata.messageId);
    if (!parent?.server || parent.unsentAt !== undefined) throw mediaUnavailable();
    const existing = (await history.listMedia(parent.conversationId)).find((row) => row.messageId === metadata.messageId);
    if (existing && !sameMediaIdentity(existing, metadata)) throw mediaUnavailable();
    const localBytes = existing ? await history.readMedia(metadata.id) : null;
    context.live();
    const bytes = localBytes ?? await context.transport.download(metadata);
    context.live();
    await history.persistVerifiedMediaAndAck(metadata, bytes, (row) => {
      // Begin captured-account work synchronously under the adapter's lock.
      context.live(); return context.transport.ack(row.id);
    });
    context.live();
  }

  /** Server delivery row for one attachment, used to authorize peer bytes. */
  async function pendingMediaFor(attachmentId: string): Promise<MediaMetadata | null> {
    const context = mediaContext(), id = uuid(attachmentId);
    const row = (await context.transport.fetchDeliveries()).find((item) => item.id === id);
    context.live();
    return row ? { id: row.id, messageId: row.messageId, direction: "IN", sha256: row.sha256,
      mime: row.mime, byteSize: row.byteSize, width: row.width, height: row.height,
      durationMs: row.durationMs, expiresAt: row.expiresAt } : null;
  }

  /**
   * Lifts the parked-attachment wait. Only a deliberate person action calls
   * this: an automatic wake must not turn one broken attachment back into a
   * download loop.
   */
  const clearMediaRetry = () => { mediaRetryAt.clear(); };

  /**
   * Downloads and acknowledges offered attachments, bounded per sweep.
   *
   * `wrote` is a conservative upper bound: `false` only when no receive was
   * attempted at all (nothing offered, an absent parent, or a cooldown-parked
   * attachment), so no attachment or message row can have moved. A receive
   * reports `true` before it settles, because its bytes, its ACK and its READY
   * state can each change what the conversation list previews.
   */
  const syncMedia = (): Promise<{ wrote: boolean }> => {
    if (mediaSyncing) return mediaSyncing;
    const run = async (): Promise<{ wrote: boolean }> => {
      const context = mediaContext(), attempted = new Set<string>();
      const discoveryRevision = mediaDiscoveryRevision;
      let failed = false;
      // A cooldown-parked attachment is not a completed discovery: keep the
      // revision open so the next pass re-enters the full media sweep instead
      // of silently waiting for an unrelated event.
      let parked = false;
      let wrote = false;
      const receive = async (metadata: MediaMetadata) => {
        const retryAt = mediaRetryAt.get(metadata.id);
        if (retryAt !== undefined && retryAt > Date.now()) { parked = true; return false; }
        attempted.add(metadata.id);
        // An attempted receive may persist bytes, ACK the delivery and move the
        // attachment to READY; all three are writes the summaries can reflect.
        wrote = true;
        try { await receiveMedia(metadata, context); mediaRetryAt.delete(metadata.id); return true; }
        catch (error) {
          context.live(); failed = true;
          mediaRetryAt.set(metadata.id, Date.now() + MEDIA_RETRY_COOLDOWN_MS);
          // One attachment id and a reason: enough to name the defect from
          // logcat, never message text or bytes.
          logError("chat media delivery failed:",
            metadata.id, metadata.mime, error instanceof Error ? error.message : String(error));
          return false;
        }
      };
      // An ACK may already be recorded remotely while local READY settlement was
      // lost. Such rows no longer appear in discovery: retry from trusted expiry
      // and bytes, never from a locally invented outgoing retention timestamp.
      for (const conversation of await history.listConversations()) {
        context.live();
        for (const row of await history.listMedia(conversation.conversationId)) {
          if (attempted.size >= 100) break;
          if (row.state === "AWAITING_ACK" && row.expiresAt !== null && row.expiresAt > Date.now()) await receive(row);
        }
        if (attempted.size >= 100) break;
      }
      for (let page = 0; page < 10; page++) {
        context.live();
        const deliveries: MediaDelivery[] = await context.transport.fetchDeliveries();
        let progress = 0;
        for (const delivery of deliveries) {
          context.live();
          if (attempted.has(delivery.id)) continue;
          attempted.add(delivery.id);
          const parent = await history.getMessage(delivery.messageId);
          // Text/state sync owns parents. Do not fabricate one from media or
          // download/ACK a suppressed or not-yet-durable message.
          if (!parent?.server || parent.unsentAt !== undefined) continue;
          if (await receive({ ...delivery, direction: parent.authorId === scope.accountId ? "OUT" : "IN" })) progress++;
        }
        // No cursor exists. ACK progress is the only way to drain a full page;
        // remember attempted IDs too, so stuck rows aren't retried within a wake.
        if (deliveries.length < 100 || progress === 0) break;
      }
      if (failed) throw mediaUnavailable();
      // Only a sweep with nothing parked has actually discovered every offered
      // delivery; otherwise the fast path must be able to escalate again.
      if (!parked) discoveredMediaRevision = discoveryRevision;
      return { wrote };
    };
    mediaSyncing = run().finally(() => { mediaSyncing = null; });
    return mediaSyncing;
  };
  return {
    /** Canonical lifetime for optional peer work; no second Auth owner. */
    signal: controller.signal,
    prepare,
    async start(platform: "web" | "android" | "ios") { await call("REGISTER", { platform }); },
    async request(otherId: string) { return uuid(await call("CREATE", { otherId: uuid(otherId) }) as string); },
    async accept(conversationId: string) {
      const id = uuid(conversationId), expectedEpoch = await observedEpoch(id);
      await call("ACCEPT", { conversationId: id, ...(expectedEpoch ? { expectedEpoch } : {}) });
    },
    async end(conversationId: string) { await mediaMutation("END", { conversationId: uuid(conversationId) }); },
    async block(conversationId: string) { await mediaMutation("BLOCK", { conversationId: uuid(conversationId) }); },
    async setPrivateState(conversationId: string, operation: "HIDE" | "UNHIDE" | "DECLINE") {
      await call("PRIVATE", { conversationId: uuid(conversationId), operation });
    },
    async setMuted(conversationId: string, muted: boolean) {
      if (typeof muted !== "boolean") throw new Error("Invalid mute preference");
      const result = await call("MUTE", { conversationId: uuid(conversationId), muted });
      if (result !== muted) throw new Error("Invalid mute response");
    },
    /** Pin state is conversation-wide; the returned list is the authority. */
    async setPinned(conversationId: string, messageId: string, pinned: boolean) {
      if (typeof pinned !== "boolean") throw new Error("Invalid pin state");
      const conversation = uuid(conversationId), id = uuid(messageId);
      const value = await call("PIN", { conversationId: conversation, messageId: id, pinned });
      if (!Array.isArray(value) || value.length > 3) throw new Error("Invalid pin response");
      const pins = value.map((entry) => uuid(entry as string));
      if (new Set(pins).size !== pins.length) throw new Error("Invalid pin response");
      if (pinned !== pins.includes(id)) throw new Error("Invalid pin response");
    },
    async removeMessage(conversationId: string, messageId: string, unsend: boolean) {
      const conversation = uuid(conversationId), id = uuid(messageId);
      await withMediaMutation(async () => {
        const pending = !unsend ? await history.getMessage(id) : null;
        assertOpen();
        if (pending && !pending.server) {
          // The adapter rechecks own author/conversation/pending state under the
          // durable transaction; a server echo racing this read cannot slip in.
          await history.removeMediaForMessage(id, conversation);
          assertOpen();
          return;
        }
        uuid(await call(unsend ? "UNSEND" : "DELETE_FOR_ME", { conversationId: conversation, messageId: id }) as string);
        // Do not apply the mutation response out of order and skip intervening
        // state from another own device. Fetch from the durable cursor instead.
        await syncState();
      });
    },
    async clearConversation(conversationId: string, throughSequence: number) {
      uuid(await mediaMutation("CLEAR_FOR_ME", { conversationId: uuid(conversationId), throughSequence: positiveSequence(throughSequence) }) as string);
      await syncState();
    },
    async setReadReceipts(enabled: boolean) { await call("RECEIPTS", { enabled }); },
    async setOpenMessages(enabled: boolean) { await call("CONTACT_MODE", { enabled }); },
    async getPreferences(): Promise<MessagingPreferences> {
      const value = object(await call("PREFERENCES"));
      if (typeof value.openMessages !== "boolean" || typeof value.readReceipts !== "boolean") {
        throw new Error("Invalid chat preferences");
      }
      return { openMessages: value.openMessages, readReceipts: value.readReceipts };
    },
    async receiptView(conversationId: string, messageIds: string[], signal?: AbortSignal) {
      if (messageIds.length > 100 || new Set(messageIds).size !== messageIds.length) throw new Error("Invalid receipt request");
      const ids = messageIds.map(uuid);
      const value = object(await call("RECEIPT_VIEW", { conversationId: uuid(conversationId), messageIds: ids }, signal));
      if ((value.context !== null && (typeof value.context !== "string" || !/^[0-9a-f]{64}$/.test(value.context)))
        || !Array.isArray(value.readIds) || value.readIds.length > ids.length) throw new Error("Invalid receipt response");
      const readIds = value.readIds.map((id: unknown) => uuid(id as string));
      if (new Set(readIds).size !== readIds.length || readIds.some((id: string) => !ids.includes(id))
        || (value.context === null && readIds.length > 0)) throw new Error("Invalid receipt response");
      return { context: value.context as string | null, readIds };
    },
    async observeReceipt(conversationId: string, context: string, messageId: string, signal?: AbortSignal) {
      if (!/^[0-9a-f]{64}$/.test(context)) throw new Error("Invalid receipt context");
      const value = await call("RECEIPT_OBSERVE", { conversationId: uuid(conversationId), context, messageId: uuid(messageId) }, signal);
      if (typeof value !== "boolean") throw new Error("Invalid receipt response");
      return value;
    },
    async send(value: HumanMessage) {
      assertOpen();
      // The captured payload decides the classification; a caller cannot send a
      // location or report context through the plain-text path.
      const message = copyOutgoingMessage(value);
      if (message.authorId !== scope.accountId) throw new Error("Invalid messaging author");
      await history.enqueueOutgoing(message, await observedEpoch(message.conversationId));
      assertOpen();
    },
    async sendMedia(value: HumanMessage, input: MediaMetadata, bytes: ArrayBuffer) {
      const context = mediaContext(), message = copyMediaMessage(value), metadata = copyMediaMetadata(input);
      if (message.authorId !== scope.accountId || metadata.direction !== "OUT" || metadata.messageId !== message.id
        || metadata.expiresAt !== null) throw mediaUnavailable();
      // Stamp the admission instant once; SEND later relays this exact value so
      // the receiver's run detector does not measure upload latency.
      const composed: HumanMessage = message.createdAt === undefined
        ? { ...message, createdAt: Date.now() } : message;
      await history.enqueueOutgoingWithMedia(composed, metadata, bytes,
        await observedEpoch(message.conversationId));
      context.live();
    },
    async downloadMedia(conversationId: string, attachmentId: string) {
      const context = mediaContext(), id = uuid(attachmentId);
      const row = (await history.listMedia(uuid(conversationId))).find((item) => item.id === id);
      if (!row || row.expiresAt === null) throw mediaUnavailable();
      if (row.expiresAt <= Date.now()) { context.live(); throw new PhotoUnavailableError(); }
      // An explicit request is the one caller allowed to ignore the parked retry.
      mediaRetryAt.delete(id);
      await receiveMedia(row, context);
    },
    /** Server delivery row for one attachment, used to authorize peer bytes. */
    pendingMedia: pendingMediaFor,
    /**
     * Imports bytes that arrived over the optional same-account peer channel.
     * The peer is only a byte source: a current server delivery row must match
     * the digest/size/mime/parent, and the normal canonical delivery ACK still
     * happens. A peer transfer DONE is never treated as a server ACK.
     */
    async importPeerMedia(input: MediaMetadata, bytes: ArrayBuffer) {
      const context = mediaContext(), metadata = copyMediaMetadata(input);
      if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== metadata.byteSize) throw mediaUnavailable();
      const pending = await pendingMediaFor(metadata.id);
      context.live();
      if (metadata.direction !== "IN" || !pending || pending.messageId !== metadata.messageId
        || pending.sha256 !== metadata.sha256 || pending.byteSize !== metadata.byteSize
        || pending.mime !== metadata.mime || pending.width !== metadata.width
        || pending.height !== metadata.height || pending.durationMs !== metadata.durationMs
        || pending.expiresAt !== metadata.expiresAt) throw mediaUnavailable();
      await history.persistVerifiedMediaAndAck(metadata, bytes, (row) => {
        // Begin captured-account work synchronously under the adapter's lock.
        context.live(); return context.transport.ack(row.id);
      });
      context.live();
    },
    /**
     * Run an authority-invalidating action that lives outside this session (the
     * app-wide block/unblock API) under the same media fence as END/BLOCK, so no
     * pending upload or download can commit under the pre-action authority.
     */
    fence: <T>(work: () => Promise<T>): Promise<T> => withMediaMutation(work),
    /**
     * Explicit user retry of one failed send. Rebinds the durable row to the
     * boundary the user is acting in and makes it claimable again.
     *
     * Only the user may do this. A flush pass that silently rebound a refused
     * send would recast intent composed in an older request/connection into the
     * current one, which is exactly what the relationship epoch prevents.
     */
    async retryOutgoing(messageId: string) {
      assertOpen();
      const id = uuid(messageId);
      const message = await history.getMessage(id);
      if (!message || message.authorId !== scope.accountId || message.server) throw new Error("Message unavailable");
      const epoch = await observedEpoch(message.conversationId);
      if (!epoch) throw new Error("Conversation boundary unavailable");
      if (!await history.retryOutgoing(id, epoch)) throw new Error("Message is no longer retryable");
      assertOpen();
    },
    sync, syncState, flush, sendNow, refreshConversations, flushMedia, syncMedia, clearMediaRetry,
    reconcileConversation,
    needsMediaDiscovery: () => mediaDiscoveryRevision !== discoveredMediaRevision,
    close() { controller.abort(); mediaController.abort(); return Promise.resolve(history.close()); },
  };
}
