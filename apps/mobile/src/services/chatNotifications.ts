/** What a chat notification actually carries across the bridge: a wake id and
 * the conversation it belongs to. Sender, preview and reply token stay native;
 * dismissal needs no message metadata at all. */
export interface ChatNotificationArrival {
  notificationId: string;
  conversationId: string;
}

/** One local message, reduced to the facts the conversation index counts as
 *  unread: a peer message, not read here, not unsent, positioned after the
 *  read-through. Dismissal reads this same state so the shade and the unread
 *  badge cannot disagree. */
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

/**
 * Whether anything in this conversation is still unread after a read committed
 * `throughSequence`: a peer message this device has not marked read, or one the
 * commit did not reach. This is the conversation index's rule, applied to the
 * state as it stands *after* the commit.
 *
 * A message whose own position is unknown cannot be shown to be read, so it
 * counts as unread: the notification stays rather than being cleared on a
 * comparison that never happened. An unusable boundary fails closed the same
 * way.
 */
export function unreadAfterRead(
  messages: readonly ChatUnreadMessage[],
  accountId: string,
  throughSequence: number,
): boolean {
  if (!Number.isSafeInteger(throughSequence) || throughSequence < 0) return true;
  return messages.some((message) => {
    if (message.authorId === accountId || message.readLocally === true || message.unsentAt !== undefined) return false;
    const sequence = message.server?.sequence;
    // No usable position: keep the wake. A real message sequence is positive,
    // so zero, a fraction and a missing field all mean "cannot prove read".
    if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) return true;
    return sequence > throughSequence;
  });
}

/**
 * The wakes a completed read clears: this conversation's notifications, and
 * only while the conversation has nothing left unread.
 *
 * There is no time and no message sequence to compare. A conversation with
 * unread state keeps its notification no matter when it arrived, which is also
 * why a legacy wake with no metadata needs no special case. The caller
 * snapshots the list before it reads the unread state, so a wake posted while
 * the decision is being made is not in the snapshot and survives.
 */
export function dismissibleAfterRead(
  arrivals: readonly ChatNotificationArrival[],
  conversationId: string,
  unreadRemaining: boolean,
): string[] {
  if (unreadRemaining) return [];
  return arrivals
    .filter((entry) => entry.conversationId === conversationId)
    .map((entry) => entry.notificationId);
}
