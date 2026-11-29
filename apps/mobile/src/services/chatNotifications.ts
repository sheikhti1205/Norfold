/** What a chat notification actually carries across the bridge: a wake id and
 * the conversation it belongs to. Sender, preview and reply token stay native,
 * and a wake names no message, so coverage is decided from the conversation's
 * own read state rather than from metadata the payload does not have. */
export interface ChatNotificationArrival {
  notificationId: string;
  conversationId: string;
}

/** One local message, reduced to the facts unread state is decided from: who
 *  wrote it, whether this device read or erased it, and the server position it
 *  was accepted at. */
export interface ChatUnreadMessage {
  authorId: string;
  readLocally?: boolean;
  unsentAt?: number;
  server?: { sequence: number } | null;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The arrivals a native list actually vouched for. Anything malformed or of
 *  the wrong shape is dropped rather than guessed at; any other field the
 *  platform happens to send is ignored. */
export function parseChatNotificationArrivals(value: unknown): ChatNotificationArrival[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const list = (value as { notifications?: unknown }).notifications;
  if (!Array.isArray(list)) return [];
  const arrivals: ChatNotificationArrival[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.notificationId !== "string" || !uuid.test(row.notificationId)) continue;
    if (typeof row.conversationId !== "string" || !uuid.test(row.conversationId)) continue;
    arrivals.push({ notificationId: row.notificationId, conversationId: row.conversationId });
  }
  return arrivals;
}

/** The accepted server position of a message, or null when it has none. A real
 *  sequence is positive, so zero, a fraction and a missing field are all "no
 *  position" rather than a position at the start of the conversation. */
function position(message: ChatUnreadMessage): number | null {
  const sequence = message.server?.sequence;
  return typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence > 0 ? sequence : null;
}

/**
 * The rule for a message the server positioned, tested against the persisted
 * read-through cursor: a peer message this device did not write, read or erase,
 * past the cursor.
 *
 * The conversation index counts its unread badge with this, and notification
 * coverage clears with this, so a positioned message cannot be unread in the
 * shade and read in the badge. A row with no position is a different question:
 * the badge must not invent a position for it, and `unpositionedPeer` names the
 * fail-closed answer a wake needs.
 */
export function positionedUnread(
  message: ChatUnreadMessage,
  accountId: string,
  readThrough: number,
): boolean {
  if (message.authorId === accountId || message.readLocally === true || message.unsentAt !== undefined) return false;
  const sequence = position(message);
  return sequence !== null && sequence > readThrough;
}

/**
 * The named fail-closed rule for a peer row with no usable position. Nothing
 * proves such a message read, so it keeps a wake. It is deliberately not
 * counted by the badge: a count that can never fall would never clear.
 */
export function unpositionedPeer(message: ChatUnreadMessage, accountId: string): boolean {
  return message.authorId !== accountId && message.readLocally !== true
    && message.unsentAt === undefined && position(message) === null;
}

/** Both rules together, for the one place that has to fail closed on
 *  everything: the single-read judgement a caller uses to describe a commit. */
export function messageUnread(
  message: ChatUnreadMessage,
  accountId: string,
  readThrough: number,
): boolean {
  return unpositionedPeer(message, accountId) || positionedUnread(message, accountId, readThrough);
}

/**
 * Whether anything in this conversation is still unread after a read committed
 * `throughSequence`: a peer message this device has not marked read, or one the
 * commit did not reach. This is the conversation index's rule, applied to the
 * state as it stands *after* the commit.
 *
 * A message whose own position is unknown cannot be shown to be read, so it
 * counts as unread: a judgement that never happened fails closed. An unusable
 * boundary fails closed the same way.
 */
export function unreadAfterRead(
  messages: readonly ChatUnreadMessage[],
  accountId: string,
  throughSequence: number,
): boolean {
  if (!Number.isSafeInteger(throughSequence) || throughSequence < 0) return true;
  return messages.some((message) => messageUnread(message, accountId, throughSequence));
}

/**
 * The read boundary a conversation's own rows prove: the highest position among
 * the messages this device read. A commit marks exactly the rows it reached, so
 * this can only be at or below the stored cursor. A mistake lowers it and keeps
 * a wake, never the reverse.
 */
export function provenReadThrough(messages: readonly ChatUnreadMessage[], accountId: string): number {
  let through = 0;
  for (const message of messages) {
    const sequence = position(message);
    if (sequence === null || sequence <= through) continue;
    if (message.authorId !== accountId && message.readLocally === true) through = sequence;
  }
  return through;
}

/** The highest position this conversation holds for a peer message, zero when
 *  it holds none. This is what a wake is measured against: the conversation
 *  state at the moment the wake was first listed. */
export function newestPeerPosition(messages: readonly ChatUnreadMessage[], accountId: string): number {
  let newest = 0;
  for (const message of messages) {
    if (message.authorId === accountId) continue;
    const sequence = position(message);
    if (sequence !== null && sequence > newest) newest = sequence;
  }
  return newest;
}

/**
 * Whether one listed wake is proven covered by the conversation's state.
 *
 * A wake names no message, so it is never covered by an absence: it is covered
 * only when this state accounts for everything that could have produced it -
 * nothing the server positioned is unread, no peer row is unpositioned, and the
 * reader has since read a peer message beyond the position the conversation had
 * when the wake was first listed.
 *
 * Anything less keeps the wake. A wake swept a little late is recoverable; a
 * wake cleared over a message the reader has not seen is not.
 */
export function wakeCovered(
  messages: readonly ChatUnreadMessage[],
  accountId: string,
  floor: number,
): boolean {
  const through = provenReadThrough(messages, accountId);
  if (messages.some((message) => messageUnread(message, accountId, through))) return false;
  return messages.some((message) => message.authorId !== accountId
    && message.readLocally === true && (position(message) ?? 0) > floor);
}

/**
 * The wakes a completed read clears: this conversation's own wakes, and only the
 * ones whose coverage this state proves.
 *
 * `floors` holds the conversation position each wake was first listed at. A wake
 * with no recorded position is never named: without it there is nothing to show
 * the wake is older than the messages this read accounts for.
 */
export function dismissibleWakes(
  arrivals: readonly ChatNotificationArrival[],
  conversationId: string,
  messages: readonly ChatUnreadMessage[],
  accountId: string,
  floors: ReadonlyMap<string, number>,
): string[] {
  return arrivals
    .filter((entry) => entry.conversationId === conversationId)
    .filter((entry) => {
      const floor = floors.get(entry.notificationId);
      return floor !== undefined && wakeCovered(messages, accountId, floor);
    })
    .map((entry) => entry.notificationId);
}
