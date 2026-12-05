import type { ConversationProjection, ConversationSummary } from "./conversationIndex";
import type { MediaMetadata, MediaState, MediaUploadAttempt } from "./media";
import type { StateChangeEnvelope, StateCursor } from "./stateChanges";

/** Human-to-human text history. Deliberately separate from services/ai/chatStore. */
export interface MessagingScope {
  accountId: string;
  /** Random per-installation UUID, provided by the signed-in session owner. */
  deviceId: string;
}

export type MessageType = "TEXT" | "MEDIA" | "LOCATION" | "VOICE";

/** One-time static share. Never background-tracked and never request-stage. */
export interface StaticLocation {
  lat: number;
  lng: number;
  /** Bounded device estimate in metres; a user-chosen manual pin has no estimate. */
  accuracy: number | null;
}

export interface HumanMessage {
  /** Stable client-generated UUID: transport retries must preserve it. */
  id: string;
  conversationId: string;
  authorId: string;
  recipientId: string;
  body: string;
  /** Absent only for legacy history whose classification was never received.
   * Never infer TEXT from body or missing attachment metadata. */
  messageType?: MessageType;
  /** Report-linked contact. Only the id is stored; the report is read live so a
   * later-inaccessible report can render "Report unavailable" instead of a
   * stale private snapshot. TEXT only. */
  contextReportId?: string;
  /** The message this one answers, in the same conversation. Only the id is
   * stored: the quoted body is read live, so a later unsend reads as gone
   * instead of replaying a snapshot the author erased. */
  replyToId?: string;
  /** Present exactly on a LOCATION message. */
  location?: StaticLocation;
  /** When the author's device created the message, in epoch milliseconds.
   * Optional because pre-existing history and older peers never sent it. */
  createdAt?: number;
}

/**
 * Monotonic historical knowledge, never live permission or receipt context.
 *
 * Adapters derive these from conversation watermarks rather than storing a fact
 * per message: a peer's later reply proves earlier own messages seen, a receipt
 * RPC and an observation each advance one position per conversation.
 */
export interface MessageReadFacts {
  readByPeer?: boolean;
  readLocally?: boolean;
  receiptObserved?: boolean;
}

export interface StoredHumanMessage extends HumanMessage, MessageReadFacts {
  server?: { eventId: string; sequence: number };
  /** Present when the author unsent this message; `body` is then empty. */
  unsentAt?: number;
}

/**
 * How long a device keeps the body of an unsent message before deleting it.
 * The window exists only for accountability: a recipient can still report what
 * was said, and the report carries the same bounded evidence as any other.
 */
export const UNSENT_HOLD_MS = 24 * 60 * 60 * 1000;

/**
 * Local-only retained copy of an unsent message, held for `UNSENT_HOLD_MS`.
 *
 * It is never part of a transcript, preview, search, gallery, notification,
 * snapshot or sync payload. Only `getUnsentHold` may read it, and only the
 * report path calls that. The server remains destructive: this is a device
 * memory, not a second delivered-body archive.
 */
export interface UnsentHold {
  messageId: string;
  conversationId: string;
  authorId: string;
  recipientId: string;
  body: string;
  contextReportId?: string;
  replyToId?: string;
  location?: StaticLocation;
  heldAt: number;
  expiresAt: number;
}

/**
 * One chat attachment. Metadata only: the bytes live in the dedicated
 * `mediaBytes` store on every platform, because the SQLite bridge cannot carry
 * binary. A record never proves its own bytes exist; only the byte store does.
 *
 * `state` is the whole upload/ACK lifecycle and `token`/`leaseUntil` are the
 * lease that fences a stale attempt. They are present exactly while
 * `state === "UPLOADING"`.
 */
export interface MediaAttachment extends MediaMetadata {
  state: MediaState;
  attempts: number;
  /** Least-recently-used ordering for eviction; updated when bytes are read. */
  lastAccessAt: number;
  token?: string;
  leaseUntil?: number;
}

/**
 * The slice of the byte store the history adapters use. Injected so the two
 * durable stores stay independent. Ordering plus the account Web Lock prevents
 * adapter-owned cleanup from deleting bytes owned by a committed record.
 *
 * Trusted dependency contract: for one account, this port's backing database
 * belongs to exactly ONE metadata database (installation + backend). Multiple
 * handles of that same history may share it. Different installations/backends
 * must use different byte databases, even for the same account; otherwise an
 * orphan sweep cannot know the other history's live set. The platform owner is
 * responsible for choosing that database and closing it after history drains.
 */
export interface MediaBytesPort {
  /** Rejects rather than evicting when the account budget is full. */
  put(accountId: string, attachmentId: string, bytes: ArrayBuffer): Promise<void>;
  get(accountId: string, attachmentId: string): Promise<ArrayBuffer | null>;
  has(accountId: string, attachmentId: string): Promise<boolean>;
  delete(accountId: string, attachmentIds: readonly string[]): Promise<void>;
  keys(accountId: string): Promise<string[]>;
  /** Removes entries whose id is not in `keep`, bounded by `limit`. */
  sweep(accountId: string, keep: ReadonlySet<string>, limit: number): Promise<number>;
  clearAccount(accountId: string): Promise<void>;
}

/**
 * A verified inbound attachment whose parent message is not visible here yet.
 * The caller defers and retries after the text sync; it must never ACK, and no
 * row or byte was written.
 */
export class MediaParentUnavailableError extends Error {
  constructor(readonly messageId: string) {
    super("Media parent is not available");
    this.name = "MediaParentUnavailableError";
  }
}

// Stored in the outbox's existing lease slot while FAILED (and no token is held).
export const OUTBOX_PARKED = -1;

export interface OutboxEntry {
  messageId: string;
  /** NEEDS_REVIEW is the durable unknown-classification quarantine projected
   * from the parent, not a retryable transport failure. Wake/flush skips it;
   * authority or explicit matching text/media admission can resolve it. */
  status: "QUEUED" | "SENDING" | "FAILED" | "NEEDS_REVIEW";
  attempts: number;
  token?: string;
  leaseUntil?: number;
  /** Only on a transient FAILED row: earliest automatic retry, in epoch milliseconds. */
  nextAttemptAt?: number;
  /** Only on a terminal FAILED row: explicit retry is required. */
  parked?: true;
  /** Opaque relationship epoch observed when the send was queued. It is part of
   * the queued intent, not of the message, so a restart cannot re-bind an older
   * send to a newer request/connection boundary. */
  expectedEpoch?: string;
  /**
   * Explicit "the server accepted this exact message id, its echo has not
   * landed yet" state. Local knowledge only: it carries no server timestamp and
   * no server identity, and the authoritative echo still removes the entry and
   * supplies the event/sequence. An accepted row is never leased again, because
   * re-sending work the server already committed would duplicate the RPC.
   */
  accepted?: boolean;
}

export interface OutgoingAttempt {
  message: HumanMessage;
  token: string;
  attempt: number;
  /** The boundary this queued send observed; absent only for legacy rows. */
  expectedEpoch?: string;
}

/**
 * Everything the submit lane needs for one SEND, read under one durable turn.
 *
 * The lease only ever covers `message.id`: no other queued row is touched, and
 * an echo, erase or foreign lease that landed before this turn is visible here
 * instead of between four separate reads.
 */
export interface SubmitClaim {
  attempt: OutgoingAttempt;
  /** The row as this device still sees it, re-read in the same turn; `null` when
   * a delete-for-me/clear already hid it. */
  message: StoredHumanMessage | null;
  /** The head this device last applied for the claimed row's conversation. */
  checkpoint: import("./conversationHead").ConversationHead | null;
}

/**
 * MUST come from a participant-authorized transport validator, not push payloads.
 * This local boundary checks shape/scope/idempotency, not server authorization.
   * Sequence is the legacy globally allocated message identity used by clear and
   * read-through watermarks, never a per-conversation progress/HEAD cursor.
   * TEXT is the legacy transport event kind, not the message classification.
 */
export interface MailboxEnvelope extends MessagingScope {
  mailboxId: string;
  /**
   * Publication position in this conversation for this account, when the server
   * reports it. A pre-cursor server omits it (or sends null); the page is then
   * left unacknowledged and redelivered by the next SYNC instead of being
   * settled through a cursor the server does not have.
   */
  position?: number;
  event: {
    kind: "TEXT";
    eventId: string;
    sequence: number;
    message: HumanMessage;
  };
}

export interface PersistenceReceipt extends MessagingScope {
  mailboxId: string;
  eventId: string;
}

/**
 * Portable history data. Deliberately plain: no adapter, no device identity and
 * no cursor. A restore must never claim to have applied metadata it does not
 * have, so the state cursor is not part of a backup.
 *
 * `body: null` means suppressed (unsent or deleted-for-me). `body: ""` is a
 * legitimate body: an image-only message has no caption (SQLite v5 relaxed the
 * `messages` CHECK so `''` is storable, and the web adapter stores `""` too).
 * Neither adapter may collapse one into the other: suppression is carried by
 * `unsentAt`/`deletedForMe`/`clears`, not by the empty string.
 */
export interface SnapshotConversation {
  id: string;
  lastSequence: number;
  /** Non-null display metadata; 0 means the adapter never observed a timestamp. */
  createdAt: number;
  updatedAt: number;
}

export interface SnapshotMessage extends MessageReadFacts {
  id: string;
  conversationId: string;
  authorId: string;
  recipientId: string;
  body: string | null;
  /** NULL/absent means legacy unknown; suppression never erases classification. */
  messageType?: MessageType | null;
  /** v3 portable payload: a live report reference on a TEXT message. */
  contextReportId?: string | null;
  /** The message this one answers, when the sender replied. */
  replyToId?: string | null;
  /** v3 portable payload: one static coordinate set on a LOCATION message. */
  location?: StaticLocation | null;
  /** Only accepted messages are portable; a pending send is not history. */
  serverEventId: string;
  serverSequence: number;
  unsentAt: number | null;
  /** `null` when the adapter never observed one; 0 means unknown after normalisation. */
  createdAt: number | null;
}

/**
 * One verified attachment in a backup. The metadata is portable; the bytes
 * travel beside the snapshot (Drive media objects, or the caller's media map)
 * so a text-only export can never pretend to hold media it does not have.
 */
export type SnapshotAttachment = MediaMetadata;

export interface HistorySnapshot {
  conversations: SnapshotConversation[];
  messages: SnapshotMessage[];
  /** Settled attachments of accepted, visible messages. */
  attachments?: SnapshotAttachment[];
  tombstones: { messageId: string; conversationId: string; recipientId: string | null;
    unsentAt: number; unsentBy: string }[];
  deletedForMe: { messageId: string; conversationId: string | null; deletedAt: number }[];
  clears: { conversationId: string; throughSequence: number; clearedAt: number }[];
}

export interface ImportReport {
  conversations: number;
  messages: number;
  attachments: number;
  tombstones: number;
  deletedForMe: number;
  clears: number;
}

/** Canonical account/device-local history on SQLite or IndexedDB. */
export interface MessagingHistory {
  /**
   * A receipt RPC reported these own messages read. One conversation-level
   * watermark is written, never a fact per message, so a receipt round costs one
   * write however many ids it returned. Ids that are not this account's own
   * visible accepted message in the conversation are skipped, so an id erased by
   * another device during the round trip cannot discard the rest; a batch with no
   * valid id at all is refused.
   */
  markPeerReadThrough(conversationId: string, messageIds: readonly string[]): Promise<void>;
  /**
   * This device observed the conversation through `throughSequence`. One
   * watermark write replaces the per-message observation fan-out; a position the
   * local history does not contain is refused, and zero is a no-op on both
   * adapters.
   */
  markReceiptObservedThrough(conversationId: string, throughSequence: number): Promise<void>;
  /** `expectedEpoch` is the cached relationship boundary the caller observed;
   * the server refuses a new send that no longer matches it. */
  enqueueOutgoing(message: HumanMessage, expectedEpoch?: string): Promise<void>;
  getMessage(id: string): Promise<StoredHumanMessage | null>;
  listMessages(conversationId: string): Promise<StoredHumanMessage[]>;
  /**
   * Bounded local search across this account's own visible messages. Matches an
   * ordinary stored body, or a chat file message's decoded display filename and
   * readable caption; a marker's encoded line is never searchable text.
   * Case-insensitive literal substring; newest first; never reads an unsent
   * hold, an erased body or another account's row. `limit` defaults to 50, max
   * 100.
   */
  searchMessages(query: string, limit?: number): Promise<StoredHumanMessage[]>;
  /** Local inbox remains enumerable offline, including cached relationship rows. */
  listConversations(): Promise<ConversationSummary[]>;
  /** The relationship boundary this device last cached for one conversation.
   * A send binds to it before it can be committed, so it is a targeted read:
   * deriving one epoch from `listConversations` puts an account-wide scan (all
   * conversations, messages and outbox rows) on the commit's critical path. */
  getConversationEpoch(conversationId: string): Promise<string | undefined>;
  cacheConversation(projection: ConversationProjection): Promise<void>;
  /** Local reading is independent of whether public read receipts are enabled. */
  markConversationRead(conversationId: string, throughSequence: number): Promise<void>;
  /** Body-free erasure metadata survives temporary message-mailbox expiry. */
  getStateCursor(): Promise<StateCursor | null>;
  /** Local hidden copy of an unsent message while its 24-hour window lasts.
   * Never rendered, searched, previewed, backed up or synced. */
  getUnsentHold(messageId: string): Promise<UnsentHold | null>;
  /** Ids only, for enabling the report action without loading held bodies. */
  listUnsentHolds(conversationId: string): Promise<UnsentHold[]>;
  /** Removes one held copy after it was reported. */
  deleteUnsentHold(messageId: string): Promise<void>;
  /** Deletes every hold whose window has closed; returns the count removed. */
  purgeUnsentHolds(now?: number): Promise<number>;
  /** Conversation ranges apply suppression but never certify account-wide replay. */
  applyStateChange(envelope: StateChangeEnvelope, scope?: "account" | "conversation"): Promise<StateCursor>;
  /** Local-device proof of a fully applied authorized conversation prefix.
   * Deliberately absent from portable snapshots. Never derived from max sequence. */
  getConversationCheckpoint(conversationId: string): Promise<import("./conversationHead").ConversationHead | null>;
  getConversationProgress(conversationId: string): Promise<import("./conversationHead").ConversationProgress | null>;
  saveConversationProgress(progress: import("./conversationHead").ConversationProgress): Promise<void>;
  /** CAS after complete reconciliation; not a way to acknowledge a HEAD lookup. */
  commitConversationCheckpoint(next: import("./conversationHead").ConversationHead,
    expected: import("./conversationHead").ConversationHead | null): Promise<void>;
  recordConversationUnavailable(value: import("./conversationHead").ConversationUnavailable): Promise<void>;
  listConversationUnavailable(conversationId: string): Promise<import("./conversationHead").ConversationUnavailable[]>;
  listOutbox(): Promise<OutboxEntry[]>;
  /**
   * A 60-second durable lease; expired SENDING is eligible after crash/reopen.
   * `inOrder` also holds later messages in a conversation behind a live lease.
   * Rows in cooldown are skipped and hold later messages in their conversation.
   */
  claimNextOutgoing(except?: readonly string[], inOrder?: boolean): Promise<OutgoingAttempt | null>;
  /**
   * The batch continuation of `claimNextOutgoing`, in one durable turn.
   *
   * `messageIds` is the ordered run the pass decided to aggregate, the rows that
   * follow the one it already holds; `heldToken` is that held row's live lease.
   * The adapter claims the longest prefix of that run which is still exactly this
   * conversation's next claimable rows in enqueue order: it passes over the row
   * carrying `heldToken` (the caller's own claim), passes settled or parked rows
   * over exactly as a single claim passes them, stops at the first row it can no
   * longer claim, and stops at the first row a row still ahead of it would have
   * to be overtaken for. Nothing outside the run is claimed, and every attempt
   * carries its own lease just as `claimNextOutgoing` gives it.
   */
  claimOutgoingRun(conversationId: string, messageIds: readonly string[], heldToken?: string): Promise<OutgoingAttempt[]>;
  /**
   * The submit lane's single durable turn: claim exactly this row, re-read it as
   * this device sees it, and read the checkpoint of its conversation — all before
   * any other history operation can interleave.
   *
   * `null` means this lane has nothing to send: the row is not queued (its echo
   * already settled it), another attempt holds a live lease, its classification
   * is quarantined, or it is not claimable (erased, unsent, already accepted).
   * No lease is taken in that case. A row this device already hides comes back
   * with `message: null` instead, and anything else the turn cannot read back
   * consistently refuses the claim, so the lane never sends a row the device has
   * since erased.
   */
  claimSubmitted(messageId: string, freshInOrder?: boolean): Promise<SubmitClaim | null>;
  /**
   * Records that the server accepted this attempt's exact message id, while its
   * authoritative echo is still outstanding. Compare-and-set on the live lease
   * (token + attempt + SENDING), so a settled echo (row gone) or a newer attempt
   * is never overwritten and no row is recreated. Presentation state only: no
   * server timestamp or event identity is invented, and the echo remains the
   * only authority that settles the row.
   */
  markOutgoingAccepted(attempt: OutgoingAttempt): Promise<boolean>;
  /**
   * Explicit user retry only. Rebinds a queued/failed row to the boundary the
   * user is acting in and makes it claimable again; the flush loop must never
   * call this, because silently re-binding stale intent is exactly what the
   * relationship epoch exists to prevent.
   */
  retryOutgoing(messageId: string, expectedEpoch: string): Promise<boolean>;
  /** CAS on the current lease. `null` parks, a timestamp backs off, and omitted retains legacy behavior. */
  failOutgoing(attempt: OutgoingAttempt, retryAt?: number | null): Promise<boolean>;
  /** Requires accepted strict write durability, then transaction completion. Echo confirms sent. */
  persistInbound(envelope: MailboxEnvelope): Promise<PersistenceReceipt>;
  persistInboundAndAck(envelope: MailboxEnvelope, ack: (receipt: PersistenceReceipt) => Promise<void>): Promise<void>;
  /**
   * The single durable outbound media admission point. Validates scope, parent,
   * cached CONNECTED eligibility, digest, size, budget and suppression. Writes bytes first, then the
   * message, outbox and attachment in one history transaction, and resolves only
   * after both commits. Rejection gives no success/ACK guarantee: a lost COMMIT
   * response can leave committed pending work. Reconcile/retry the same IDs;
   * only a positively acknowledged rollback permits new-byte compensation.
   * An unknown transaction outcome invalidates the SQLite handle; reopen it.
   */
  enqueueOutgoingWithMedia(message: HumanMessage, metadata: MediaMetadata, bytes: ArrayBuffer,
    expectedEpoch?: string): Promise<void>;
  /**
   * The only upload claim. Never returns an attachment whose bytes are absent,
   * whose parent is invisible, or whose text echo has not landed yet.
   */
  claimNextMediaUpload(): Promise<MediaUploadAttempt | null>;
  /** Token+attempt compare-and-set; a stale attempt can never change a newer one. */
  failMediaUpload(attempt: MediaUploadAttempt): Promise<boolean>;
  /** Upload finished: `UPLOADING` -> `AWAITING_ACK`, fenced by token+attempt. */
  completeMediaUpload(attempt: MediaUploadAttempt): Promise<boolean>;
  /**
   * The single inbound enforcement point. Independently verifies digest, exact
   * length, MIME and immutable identity, requires a visible parent, commits the
   * bytes then metadata as `AWAITING_ACK`. Rechecks live row, purge fence,
   * visible parent, stored bytes and open state before callback entry under the
   * account lock. Async callback completion is outside the lock/local queue so
   * it may reenter history. The callback must start scope-bound work at entry
   * and honor the owner's abort signal; already-entered work is not recalled.
   * ACK failure keeps bytes protected unless another operation suppressed them;
   * successful ACK marks an extant record `READY`, never recreates a removed row.
   */
  persistVerifiedMediaAndAck(
    metadata: MediaMetadata,
    verifiedBytes: ArrayBuffer,
    ack: (attachment: MediaAttachment) => Promise<void>,
  ): Promise<void>;
  /** Visible attachments for one conversation, in authoritative message order. */
  listMedia(conversationId: string): Promise<MediaAttachment[]>;
  /** Committed bytes, or `null`. Never a partial value; a read updates LRU order. */
  readMedia(attachmentId: string): Promise<ArrayBuffer | null>;
  /** Marks an acknowledged attachment `READY`; idempotent for a late replay. */
  markMediaReady(attachmentId: string): Promise<boolean>;
  /**
   * Least-recently-used eviction of `READY` records only. The row is marked
   * `EVICTED` before its bytes are deleted, so a crash leaves sweepable bytes
   * rather than a row claiming bytes that are gone.
   */
  evictMedia(limit: number): Promise<number>;
  /** Bounded orphan sweep across both stores; returns the entries removed. */
  sweepOrphanMedia(limit: number): Promise<number>;
  /** Local personal deletion, then byte cleanup. An expected pending conversation
   * requires an own, not-yet-echoed parent in that conversation at transaction
   * time; a raced server echo rejects before erasure. Already hidden is a no-op.
   * This does not retract a send already admitted by the remote server. */
  removeMediaForMessage(messageId: string, pendingConversationId?: string): Promise<void>;
  /** Media-only purge; retains text/history. Not full account deletion. */
  clearMedia(): Promise<void>;
  /** Permanent logical purge of this metadata database and captured-account
   * bytes (requires its byte port). Commits a full-history fence and removes all
   * content/index/receipt/backup-source rows before clearing/verifying bytes.
   * Ordinary operations then refuse across handles/reopen; purge retry and close
   * remain available. Failure is not completion. This is not SQLite/WAL forensic
   * erasure or an all-scopes account-deletion owner; platform/registry owns that. */
  purgeHistory(): Promise<void>;
  /** Portable history data for a backup. Never includes mailbox receipts, the
   * outbox or per-device read state. */
  exportSnapshot(): Promise<HistorySnapshot>;
  /** Merge a normalised snapshot in one transaction. Never creates send work,
   * mailbox receipts or state events, and never resurrects a suppressed body. */
  /** `media` carries verified bytes keyed by attachment id; an attachment with
   * no bytes restores as EVICTED, never as a fabricated READY row. */
  importSnapshot(snapshot: HistorySnapshot, media?: ReadonlyMap<string, ArrayBuffer>): Promise<ImportReport>;
  /** Session owner must close on sign-out/account switch; cancels active work. */
  close(): void | Promise<void>;
}
