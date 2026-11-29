/** What a chat notification actually carries across the bridge: a wake id, the
 * conversation it belongs to and the instant the device posted it. Sender,
 * preview and reply token stay native. */
export interface ChatNotificationArrival {
  notificationId: string;
  conversationId: string;
  at: number;
}

/** A completed in-app read: the conversation the reader is in and the instant
 * they reached their position. Anything the device showed after it is newer
 * than what they saw. */
export interface ChatRead {
  conversationId: string;
  boundary: number;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The arrivals a native list actually vouched for. Anything malformed, of the
 * wrong shape or from another conversation is dropped rather than guessed at. */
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
    if (typeof row.at !== "number" || !Number.isFinite(row.at)) continue;
    arrivals.push({ notificationId: row.notificationId, conversationId: row.conversationId, at: row.at });
  }
  return arrivals;
}

/**
 * The wakes a completed read covers: this conversation, posted at or before the
 * boundary.
 *
 * A notification that reached the shade after the reader reached their position
 * is a message they have not seen, so it survives. That is the whole point of
 * passing a boundary instead of clearing by conversation: a read must never
 * dismiss a newer arrival as collateral.
 */
export function coveredByRead(
  arrivals: readonly ChatNotificationArrival[],
  read: ChatRead,
): string[] {
  return arrivals
    .filter((entry) => entry.conversationId === read.conversationId && entry.at <= read.boundary)
    .map((entry) => entry.notificationId);
}
