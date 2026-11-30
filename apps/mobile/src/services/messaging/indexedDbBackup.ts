/** Portable metadata lives in the existing IDB records, never in delivery/cursor stores. */
import { BackupError } from "./backup";
import { conversationPeer, type LocalConversationState } from "./conversationIndex";
import type { HistorySnapshot, MediaAttachment, MessagingScope, SnapshotAttachment,
  SnapshotConversation, SnapshotMessage, StoredHumanMessage } from "./history";
import { sameMediaIdentity } from "./media";
import { compatibleMessageType, sameMessagePayload } from "./validation";
import { mergeReadFacts } from "./readFacts";

export interface PortableMessage extends StoredHumanMessage {
  snapshotCreatedAt?: number;
  /** Distinct from an empty MEDIA caption. Permanent even after mailbox replay. */
  snapshotSuppressed?: true;
}
export interface PortableConversation extends Omit<LocalConversationState, "peerId"> {
  peerId?: string;
  snapshot?: SnapshotConversation;
  /**
   * Conversation-level read watermarks: one record per conversation, never one
   * fact per message. `readThrough` already carries local reading; these carry
   * the peer's proven read position and this device's observed inbound position.
   */
  peerReadThrough?: number;
  receiptObservedThrough?: number;
}
export interface PortableErasure {
  kind: "UNSEND" | "DELETE_FOR_ME";
  messageId: string;
  conversationId: string | null;
  authorId?: string;
  recipientId?: string | null;
  messageSequence?: number;
  occurredAt: number;
  local?: true;
}
export interface PortableClear { conversationId: string; throughSequence: number; occurredAt: number }
export interface PortableView {
  messages: PortableMessage[];
  conversations: PortableConversation[];
  unsends: PortableErasure[];
  deletions: PortableErasure[];
  clears: PortableClear[];
  /** Settled attachment rows; the snapshot carries their metadata. */
  media?: MediaAttachment[];
}
function conflict(): never { throw new BackupError("backup: identity conflict"); }

/** Unknown legacy fields may bind to matching authority; known fields never change. */
export function erasureMatches(state: PortableErasure, message: Pick<StoredHumanMessage,
  "id" | "conversationId" | "authorId" | "recipientId">, sequence?: number): boolean {
  return state.messageId === message.id
    && (state.conversationId === null || state.conversationId === message.conversationId)
    && (state.authorId === undefined || state.authorId === message.authorId)
    && (state.recipientId == null || state.recipientId === message.recipientId)
    && (state.messageSequence === undefined || sequence === undefined || state.messageSequence === sequence);
}

export function exportPortable(view: PortableView, accountId?: string): HistorySnapshot {
  const states = new Map(view.conversations.map(state => [state.conversationId, state]));
  const conversations = new Map(view.conversations.map((state) => [state.conversationId, {
    id: state.conversationId, lastSequence: state.snapshot?.lastSequence ?? 0,
    createdAt: state.snapshot?.createdAt ?? 0, updatedAt: Math.max(state.updatedAt, state.snapshot?.updatedAt ?? 0),
  }]));
  const deleted = new Set(view.deletions.map((row) => row.messageId));
  const clears = new Map(view.clears.map((row) => [row.conversationId, row.throughSequence]));
  const unsends = new Map(view.unsends.map((row) => [row.messageId, row]));
  // Read facts are derived from the conversation's three watermarks, exactly as
  // the live reads derive them; a stored flag is a true-only union so history
  // written before the watermarks existed (or restored by a snapshot) survives.
  // The peer floor applies the reply rule to history stored before the watermark
  // existed: an earlier reply proves own messages seen.
  const peerFloors = new Map<string, number>();
  if (accountId !== undefined) {
    for (const row of view.messages) {
      if (!row.server || row.authorId === accountId) continue;
      peerFloors.set(row.conversationId, Math.max(peerFloors.get(row.conversationId) ?? 0, row.server.sequence));
    }
  }
  const derived = (row: StoredHumanMessage, sequence: number) => {
    const state = states.get(row.conversationId);
    if (!state || accountId === undefined) return undefined;
    return {
      ...(row.authorId === accountId && sequence <= Math.max(state.peerReadThrough ?? 0, peerFloors.get(row.conversationId) ?? 0)
        ? { readByPeer: true } : {}),
      ...(row.recipientId === accountId && sequence <= state.readThrough ? { readLocally: true } : {}),
      ...(row.recipientId === accountId && sequence <= (state.receiptObservedThrough ?? 0) ? { receiptObserved: true } : {}),
    };
  };
  const messages = view.messages.filter((row) => row.server).map((row) => {
    const server = row.server!;
    const prior = conversations.get(row.conversationId) ?? { id: row.conversationId, lastSequence: 0, createdAt: 0, updatedAt: 0 };
    prior.lastSequence = Math.max(prior.lastSequence, server.sequence);
    conversations.set(row.conversationId, prior);
    const unsentAt = row.unsentAt ?? unsends.get(row.id)?.occurredAt ?? null;
    const suppressed = row.snapshotSuppressed || unsentAt !== null || deleted.has(row.id)
      || server.sequence <= (clears.get(row.conversationId) ?? 0);
    return { id: row.id, conversationId: row.conversationId, authorId: row.authorId, recipientId: row.recipientId,
      body: suppressed ? null : row.body,
      contextReportId: suppressed ? null : row.contextReportId ?? null,
      replyToId: suppressed ? null : row.replyToId ?? null,
      location: suppressed ? null : row.location ? { ...row.location } : null,
      messageType: row.messageType ?? null, serverEventId: server.eventId, serverSequence: server.sequence,
      ...mergeReadFacts(row, derived(row, server.sequence)), unsentAt,
      createdAt: row.snapshotCreatedAt ?? row.createdAt ?? 0 };
  }).sort((a, b) => a.conversationId.localeCompare(b.conversationId) || a.serverSequence - b.serverSequence || a.id.localeCompare(b.id));
  // A suppressed message does not carry its media into a backup: the bubble is
  // gone, and restoring the bytes would resurrect what the user erased.
  const visible = new Set(messages.filter((row) => row.body !== null).map((row) => row.id));
  const attachments: SnapshotAttachment[] = (view.media ?? [])
    .filter((row) => visible.has(row.messageId)
      && (row.state === "READY" || row.state === "EVICTED" || row.state === "AWAITING_ACK"))
    .map((row) => ({
      id: row.id, messageId: row.messageId, direction: row.direction, sha256: row.sha256,
      mime: row.mime, byteSize: row.byteSize, width: row.width, height: row.height,
      durationMs: row.durationMs, expiresAt: row.expiresAt,
    })).sort((a, b) => a.id.localeCompare(b.id));
  const exported: HistorySnapshot = {
    conversations: [...conversations.values()].sort((a, b) => a.id.localeCompare(b.id)), messages,
    tombstones: view.unsends.map((row) => ({ messageId: row.messageId, conversationId: row.conversationId!,
      recipientId: row.recipientId ?? null, unsentBy: row.authorId!, unsentAt: row.occurredAt }))
      .sort((a, b) => a.messageId.localeCompare(b.messageId)),
    deletedForMe: view.deletions.map((row) => ({ messageId: row.messageId, conversationId: row.conversationId, deletedAt: row.occurredAt }))
      .sort((a, b) => a.messageId.localeCompare(b.messageId)),
    clears: view.clears.map((row) => ({ conversationId: row.conversationId, throughSequence: row.throughSequence, clearedAt: row.occurredAt }))
      .sort((a, b) => a.conversationId.localeCompare(b.conversationId)),
  };
  // Absent when there is no media, so a text-only export keeps the older
  // portable shape; present when there is, because metadata without it would
  // silently drop every attachment.
  return attachments.length === 0 ? exported : { ...exported, attachments };
}

/** Pure merge; caller commits all resulting canonical records in one strict transaction. */
export function mergePortable(view: PortableView, incoming: HistorySnapshot, scope: MessagingScope): PortableView {
  const messages = new Map(view.messages.map((row) => [row.id, row]));
  const conversations = new Map(view.conversations.map((row) => [row.conversationId, row]));
  const unsends = new Map(view.unsends.map((row) => [row.messageId, row]));
  const deletions = new Map(view.deletions.map((row) => [row.messageId, row]));
  const clears = new Map(view.clears.map((row) => [row.conversationId, row]));
  const claimed = new Map(incoming.messages.map((row) => [row.id, row]));
  const ensure = (id: string, peerId?: string) => {
    const prior = conversations.get(id) ?? { conversationId: id, readThrough: 0, updatedAt: 0 };
    if (peerId && prior.peerId && peerId !== prior.peerId) conflict();
    const state = { ...prior, ...(peerId ? { peerId } : {}) };
    conversations.set(id, state); return state;
  };
  // Bind historical peers too, including databases predating the index.
  for (const row of view.messages) ensure(row.conversationId, conversationPeer(scope, row));
  for (const row of incoming.conversations) {
    const state = ensure(row.id), prior = state.snapshot;
    state.snapshot = { id: row.id, lastSequence: Math.max(prior?.lastSequence ?? 0, row.lastSequence),
      createdAt: prior ? Math.min(prior.createdAt, row.createdAt) : row.createdAt,
      updatedAt: Math.max(prior?.updatedAt ?? 0, row.updatedAt) };
    state.updatedAt = Math.max(state.updatedAt, row.updatedAt);
  }
  for (const row of incoming.tombstones) {
    const state: PortableErasure = { kind: "UNSEND", local: true, messageId: row.messageId,
      conversationId: row.conversationId, authorId: row.unsentBy, recipientId: row.recipientId, occurredAt: row.unsentAt };
    const local = messages.get(row.messageId), claim = claimed.get(row.messageId);
    for (const message of [local, claim]) {
      if (message && (!erasureMatches(state, message)
        || (message.unsentAt != null && message.unsentAt !== row.unsentAt))) conflict();
    }
    state.recipientId ??= local?.recipientId ?? claim?.recipientId ?? null;
    const prior = unsends.get(row.messageId);
    if (prior && (prior.conversationId !== state.conversationId || prior.authorId !== state.authorId
      || prior.occurredAt !== state.occurredAt
      || (prior.recipientId != null && state.recipientId != null && prior.recipientId !== state.recipientId))) conflict();
    unsends.set(row.messageId, prior ? { ...prior, recipientId: prior.recipientId ?? state.recipientId } : state);
  }
  for (const row of incoming.deletedForMe) {
    const prior = deletions.get(row.messageId);
    if (prior?.conversationId != null && row.conversationId !== null && prior.conversationId !== row.conversationId) conflict();
    deletions.set(row.messageId, { ...(prior ?? { kind: "DELETE_FOR_ME", local: true, messageId: row.messageId }),
      conversationId: prior?.conversationId ?? row.conversationId, occurredAt: prior ? Math.min(prior.occurredAt, row.deletedAt) : row.deletedAt });
  }
  for (const row of incoming.clears) {
    const prior = clears.get(row.conversationId); ensure(row.conversationId);
    clears.set(row.conversationId, { ...prior, conversationId: row.conversationId,
      throughSequence: Math.max(prior?.throughSequence ?? 0, row.throughSequence), occurredAt: Math.max(prior?.occurredAt ?? 0, row.clearedAt) });
  }
  const eventOwners = new Map(view.messages.filter((row) => row.server).map((row) => [row.server!.eventId, row.id]));
  const sequenceOwners = new Map(view.messages.filter((row) => row.server).map((row) => [`${row.conversationId}:${row.server!.sequence}`, row.id]));
  for (const row of incoming.messages) {
    ensure(row.conversationId, conversationPeer(scope, row));
    const prior = messages.get(row.id), tombstone = unsends.get(row.id);
    const eventOwner = eventOwners.get(row.serverEventId), sequenceKey = `${row.conversationId}:${row.serverSequence}`;
    const sequenceOwner = sequenceOwners.get(sequenceKey);
    if ((eventOwner && eventOwner !== row.id) || (sequenceOwner && sequenceOwner !== row.id)) conflict();
    const priorSuppressed = prior?.snapshotSuppressed || prior?.unsentAt !== undefined
      || deletions.has(row.id) || !!tombstone || (prior?.server && prior.server.sequence <= (clears.get(row.conversationId)?.throughSequence ?? 0));
    if (prior && (prior.conversationId !== row.conversationId || prior.authorId !== row.authorId || prior.recipientId !== row.recipientId
      || !compatibleMessageType(prior.messageType, row.messageType)
      || (prior.server && (prior.server.eventId !== row.serverEventId || prior.server.sequence !== row.serverSequence))
      || (!priorSuppressed && row.body !== null && (prior.body !== row.body || !sameMessagePayload(prior, row)))
      || (prior.unsentAt !== undefined && row.unsentAt !== null && prior.unsentAt !== row.unsentAt))) conflict();
    const knownTime = prior?.snapshotCreatedAt ?? prior?.createdAt ?? 0, time = row.createdAt ?? 0;
    // 0 means "never observed": a restored row must carry the real instant in
    // the same field the transcript reads, not only the merge-only mirror.
    const resolvedTime = knownTime === 0 ? time : time === 0 ? knownTime : Math.min(knownTime, time);
    const unsentAt = prior?.unsentAt ?? row.unsentAt ?? tombstone?.occurredAt;
    messages.set(row.id, { ...prior, ...mergeReadFacts(prior, row), id: row.id, conversationId: row.conversationId, authorId: row.authorId, recipientId: row.recipientId,
      body: row.body ?? "", server: { eventId: row.serverEventId, sequence: row.serverSequence },
      ...(row.contextReportId ? { contextReportId: row.contextReportId } : {}),
      ...(row.replyToId ? { replyToId: row.replyToId } : {}),
      ...(row.location ? { location: { ...row.location } } : {}),
      ...((row.messageType ?? prior?.messageType) ? { messageType: row.messageType ?? prior?.messageType } : {}),
      ...(unsentAt !== undefined ? { unsentAt } : {}), ...(row.body === null ? { snapshotSuppressed: true as const } : {}),
      createdAt: resolvedTime, snapshotCreatedAt: resolvedTime });
    eventOwners.set(row.serverEventId, row.id); sequenceOwners.set(sequenceKey, row.id);
  }
  // A snapshot carries facts per message; the live adapters keep watermarks. A
  // peer read reduces to its maximum: a receipt or a later reply proves the whole
  // prefix before it. An observation does not — a sparse snapshot holding only
  // seq 10 observed says nothing about 1..9 — so the observation watermark is
  // the longest contiguous prefix the snapshot actually carries, stopping at the
  // first position it lacks. Each observed message already keeps its own record
  // flag above (`mergeReadFacts`), so no tick is lost by the cap.
  const peerRead = new Map<string, number>(), positions = new Map<string, Map<number, SnapshotMessage>>();
  for (const row of incoming.messages) {
    if (row.readByPeer) {
      peerRead.set(row.conversationId, Math.max(peerRead.get(row.conversationId) ?? 0, row.serverSequence));
    }
    let bySequence = positions.get(row.conversationId);
    if (!bySequence) positions.set(row.conversationId, bySequence = new Map());
    bySequence.set(row.serverSequence, row);
  }
  for (const [conversationId, sequence] of peerRead) {
    const state: PortableConversation = ensure(conversationId);
    state.peerReadThrough = Math.max(state.peerReadThrough ?? 0, sequence);
  }
  for (const [conversationId, bySequence] of positions) {
    // One pass, not a spread: a long conversation must not overflow the argument limit.
    let limit = 0;
    for (const sequence of bySequence.keys()) if (sequence > limit) limit = sequence;
    let through = 0;
    for (let sequence = 1; sequence <= limit; sequence += 1) {
      const message = bySequence.get(sequence);
      if (!message) break;
      // An own message occupies the sequence but is not what bit 4 describes.
      if (message.recipientId !== scope.accountId) { through = sequence; continue; }
      if (!message.receiptObserved) break;
      through = sequence;
    }
    if (through === 0) continue;
    const state: PortableConversation = ensure(conversationId);
    state.receiptObservedThrough = Math.max(state.receiptObservedThrough ?? 0, through);
  }
  // Attachments follow their parent: only a message that survives every
  // suppression may bring a row back. The metadata is immutable; a disagreement
  // between two snapshots is a contradiction, not a merge choice.
  const media = new Map((view.media ?? []).map((row) => [row.id, row]));
  for (const row of incoming.attachments ?? []) {
    const parent = messages.get(row.messageId);
    if (!parent || parent.snapshotSuppressed || parent.unsentAt !== undefined
      || deletions.has(row.messageId) || unsends.has(row.messageId)) continue;
    // Inbound rows have no valid form without a retention boundary.
    if (row.direction === "IN" && row.expiresAt === null) continue;
    const prior = media.get(row.id);
    if (prior && !sameMediaIdentity(prior, row)) conflict();
    if (!prior) media.set(row.id, { ...row, state: "EVICTED", attempts: 0, lastAccessAt: 0 });
  }
  for (const row of messages.values()) {
    const tombstone = unsends.get(row.id), deletion = deletions.get(row.id);
    for (const state of [tombstone, deletion]) if (state && !erasureMatches(state, row, row.server?.sequence)) conflict();
    if (tombstone) {
      if (row.unsentAt !== undefined && row.unsentAt !== tombstone.occurredAt) conflict();
      tombstone.recipientId ??= row.recipientId;
      row.unsentAt = tombstone.occurredAt;
    }
    if (row.snapshotSuppressed || row.unsentAt !== undefined || deletion
      || (row.server && row.server.sequence <= (clears.get(row.conversationId)?.throughSequence ?? 0))) {
      row.body = ""; row.snapshotSuppressed = true;
      delete row.contextReportId; delete row.replyToId; delete row.location;
    }
  }
  return { messages: [...messages.values()], conversations: [...conversations.values()],
    unsends: [...unsends.values()], deletions: [...deletions.values()], clears: [...clears.values()],
    media: [...media.values()] };
}
