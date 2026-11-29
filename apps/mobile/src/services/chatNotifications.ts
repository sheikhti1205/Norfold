/** What a chat notification actually carries across the bridge: a wake id and
 * the conversation it belongs to. Sender, preview and reply token stay native;
 * dismissal needs no message metadata at all. */
export interface ChatNotificationArrival {
  notificationId: string;
  conversationId: string;
}

/** The one local fact a dismissal decision reads: whether this conversation
 *  still has anything unread once the read has been committed. Mirrors the
 *  conversation index's unread rule, which is the same state the chat rail and
 *  the badge count from. */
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
 * An unusable boundary fails closed: a conversation that cannot be shown to be
 * caught up keeps its notification.
 */
export function unreadAfterRead(
  messages: readonly ChatUnreadMessage[],
  accountId: string,
  throughSequence: number,
): boolean {
  if (!Number.isSafeInteger(throughSequence) || throughSequence < 0) return true;
  return messages.some((message) => message.authorId !== accountId
    && message.readLocally !== true
    && message.unsentAt === undefined
    && (message.server?.sequence ?? 0) > throughSequence);
}

/**
 * The wakes a completed read clears: this conversation's notifications, and
 * only while the conversation has nothing left unread.
 *
 * There is no time and no message sequence to compare. A conversation with
 * unread state keeps its notification no matter when it arrived, which is also
 * why a legacy wake with no metadata needs no special case. The caller takes
 * the list once, after the read commit, so a notification posted while this was
 * being decided is not in it and survives.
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
