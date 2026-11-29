/** What a chat notification actually carries across the bridge: a wake id, the
 * conversation it belongs to, and - when the server named one - the message the
 * wake announces. Sender, preview and reply token stay native, and a wake with no
 * message identity is judged from the conversation's own read state instead. */
export interface ChatNotificationArrival {
  notificationId: string;
  conversationId: string;
  /** The wake's own message, when the server named it. Identity only. */
  messageId?: string;
}

/** One local message, reduced to the facts unread state is decided from: which
 *  message it is, who wrote it, whether this device read or erased it, and the
 *  server position it was accepted at. */
export interface ChatUnreadMessage {
  id?: string;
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
    // A wake that names its message is kept with that identity; a malformed one
    // is dropped to unnamed, which falls back to the movement proof rather than
    // trusting an id nobody can match.
    const messageId = typeof row.messageId === "string" && uuid.test(row.messageId) ? row.messageId : undefined;
    arrivals.push({
      notificationId: row.notificationId,
      conversationId: row.conversationId,
      ...(messageId ? { messageId } : {}),
    });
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
 * answer a single-read judgement needs.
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
 * The named fail-closed rule for a peer row with no usable position: nothing
 * proves such a message read, so a judgement of the whole conversation counts
 * it unread. It is deliberately not counted by the badge, because a count that
 * can never fall would never clear.
 *
 * Wake coverage does not consult it, and that is a stated limit rather than an
 * oversight: a read commit only marks positioned rows read, so an unpositioned
 * row can never be cleared by reading, and holding every wake on it would hold
 * them forever while the badge showed zero. Wakes are held on it until the
 * conversation's read position advances past the position they were listed at
 * (`wakeCovered`), which is the escape hatch that keeps that bounded.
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
 * the peer messages this device read. A commit marks exactly the rows it
 * reached, so this can only be at or below the stored cursor. A mistake lowers
 * it and keeps a wake, never the reverse.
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

/**
 * Whether one listed wake is proven covered by the state after a read.
 *
 * A wake names no message, so its only proof is movement: this read has to
 * carry the conversation's read position past the position it stood at when the
 * wake was first listed. A read that ends exactly where it started proves
 * nothing, which is what keeps a wake whose message has not reached local state
 * yet - the destructive ordering this rule exists to survive.
 *
 * `floor` is recorded once, from the read position the conversation stood at
 * before the read that could clear the wake, so the read that reads the wake's
 * own message clears it in that same call. A floor taken after that read already
 * sits at the position the read reached, so it can only delay the dismissal to
 * the next read, never bring it forward.
 *
 * The honest limit of the proof: a wake names no message, so a message still in
 * flight while a *different* message moves the position past the floor looks
 * exactly like the wake's own message being read, and that wake is cleared. The
 * in-app inbox is the durable record for that case; closing it needs a message
 * identity on the wake itself.
 *
 * A peer row with no usable position is not consulted: no commit can mark one
 * read, so requiring it would hold every wake in that conversation forever
 * while the badge reads zero. The advance past the floor is what releases
 * those wakes.
 */
export function wakeCovered(
  messages: readonly ChatUnreadMessage[],
  accountId: string,
  floor: number,
): boolean {
  const through = provenReadThrough(messages, accountId);
  if (through <= floor) return false;
  return !messages.some((message) => positionedUnread(message, accountId, through));
}

/**
 * Whether the wake's own message is proven read.
 *
 * A wake that names its message can be judged exactly: the message is in local
 * state and this device marked it read. A message that is absent, unread or
 * erased is not coverage - a wake its reader has not seen stays in the shade.
 */
function namedMessageRead(messages: readonly ChatUnreadMessage[], messageId: string): boolean {
  return messages.some((message) => message.id === messageId && message.readLocally === true);
}

/**
 * The wakes a completed read clears: this conversation's own wakes, and only the
 * ones whose coverage this state proves.
 *
 * A wake that names its own message needs exactly that message read. Every other
 * wake - an older server that names nothing, or a payload whose identity was not
 * a usable id - keeps the movement proof, because a client cannot verify what it
 * was never told: `floors` holds the read position each wake was listed at and a
 * wake with no recorded position is never named, since without it there is
 * nothing to show the read moved past the wake.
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
      if (entry.messageId !== undefined) return namedMessageRead(messages, entry.messageId);
      const floor = floors.get(entry.notificationId);
      return floor !== undefined && wakeCovered(messages, accountId, floor);
    })
    .map((entry) => entry.notificationId);
}
