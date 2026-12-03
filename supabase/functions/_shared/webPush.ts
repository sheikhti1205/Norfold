/**
 * Browser push delivery for chat wakes.
 *
 * The Android path sends a data-only message through FCM. This is the web
 * equivalent: the same eligible wakes, the same eligibility rules (checked
 * again server-side in `norfold_web_push_wakes`), delivered to the browser's
 * own push endpoint. A CHAT_CONNECTED wake carries the sender name and a
 * one-line preview so the notification can say who wrote and what they said,
 * exactly like the Android lane. A CHAT_REQUEST names its sender too (who is
 * asking) and, when a token is available, carries a single-use accept/decline
 * token with the era it binds to and the endpoint that answers it; the message
 * text itself is never sent before acceptance.
 *
 * Two deliberate safety properties:
 * - `web-push` is imported lazily. If the package cannot be bundled or loaded
 *   in a particular runtime, the web lane reports itself unavailable and FCM
 *   delivery is untouched.
 * - Missing VAPID configuration is not an error: it means this deployment has
 *   no browser push, which the settings screen already states honestly.
 */

export interface WebPushRow {
  wake_id: string;
  recipient_id: string;
  conversation_id: string;
  kind: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  /** Sender name for either kind; null only when the live row has none. */
  sender: string | null;
  /** One-line message preview for a CHAT_CONNECTED wake; null for a request. */
  preview: string | null;
  /** Relationship epoch the notification binds an accept/decline tap to. */
  epoch?: string | null;
  /** Raw single-use accept/decline token, filled in by the drain when available. */
  requestActionToken?: string | null;
  /** Absolute chat-reply endpoint, filled in by the drain from config. */
  actionUrl?: string | null;
}

export interface WebPushAdmin {
  rpc(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ data: unknown; error: { message?: string } | null }>;
}

export interface WebPushConfig {
  subject: string;
  publicKey: string;
  privateKey: string;
  /** Absolute chat-reply endpoint the request Accept/Decline actions post to. */
  actionUrl?: string;
}

/** Reads the deployment's VAPID material; null means "web push not configured". */
export function readWebPushConfig(read: (name: string) => string | undefined): WebPushConfig | null {
  const publicKey = read("WEB_PUSH_PUBLIC_KEY")?.trim();
  const privateKey = read("WEB_PUSH_PRIVATE_KEY")?.trim();
  const subject = read("WEB_PUSH_SUBJECT")?.trim();
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject: subject || "mailto:push@findbackapp.social" };
}

interface WebPushSender {
  setVapidDetails(subject: string, publicKey: string, privateKey: string): void;
  sendNotification(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string,
    options: { TTL: number },
  ): Promise<{ statusCode: number }>;
}

let senderPromise: Promise<WebPushSender | null> | null = null;

/** Lazy, single attempt: a packaging failure disables the lane, never the run. */
async function loadSender(): Promise<WebPushSender | null> {
  senderPromise ??= (async () => {
    try {
      // deno-lint-ignore no-import-prefix
      const module = await import("npm:web-push@3.6.7");
      const candidate = (module.default ?? module) as WebPushSender;
      return typeof candidate.setVapidDetails === "function" ? candidate : null;
    } catch (cause) {
      console.error("web-push unavailable; browser delivery skipped.", cause instanceof Error ? cause.message : "import failed");
      return null;
    }
  })();
  return senderPromise;
}

/** Bounds the notification shade can render; the SQL emits within them too. */
const SENDER_MAX = 64;
const PREVIEW_MAX = 200;
/** A request action token is 43 base64url chars; allow a slightly wider bound. */
const ACTION_TOKEN_MAX = 64;
/** The relationship epoch is a SHA-256 hex digest (64 chars). */
const EPOCH_MAX = 128;
/** A chat-reply URL is short; bound it so a malformed row cannot be huge. */
const ACTION_URL_MAX = 2048;

/**
 * Bounded single-line display text, or null when the value is missing, blank,
 * longer than `max`, or carries a line break. This mirrors `boundedSingleLine`
 * in ChatPushData.kt:95-100: dropping is deliberate, because a truncated sender
 * or a wrapped preview would still be content the server never vouched for.
 */
function boundedSingleLine(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return null;
  if (trimmed.includes("\n") || trimmed.includes("\r")) return null;
  return trimmed;
}

/**
 * The push body carries the wake's ids on every kind. Both kinds name the
 * sender, bounded exactly like the Android lane. A CHAT_CONNECTED wake also
 * previews the message; a CHAT_REQUEST never ships the message text, but carries
 * the accept/decline token, its epoch and the answering URL when the drain could
 * supply them. A null, blank, oversized or multi-line value is omitted rather
 * than sent — never a literal `null` or `undefined`.
 */
export type WebPushPayloadRow = Pick<
  WebPushRow,
  "wake_id" | "conversation_id" | "kind" | "sender" | "preview"
> & Partial<Pick<WebPushRow, "epoch" | "requestActionToken" | "actionUrl">>;

export function buildWebPushPayload(row: WebPushPayloadRow): string {
  const payload: Record<string, unknown> = {
    type: row.kind,
    conversationId: row.conversation_id,
    notificationId: row.wake_id,
  };
  const sender = boundedSingleLine(row.sender, SENDER_MAX);
  if (row.kind === "CHAT_CONNECTED") {
    const preview = boundedSingleLine(row.preview, PREVIEW_MAX);
    if (sender !== null) payload.sender = sender;
    if (preview !== null) payload.preview = preview;
  } else {
    if (sender !== null) payload.sender = sender;
    const token = boundedSingleLine(row.requestActionToken, ACTION_TOKEN_MAX);
    const epoch = boundedSingleLine(row.epoch, EPOCH_MAX);
    // The pipeline answers a request only with all three; a partial set stays
    // out so the worker never offers an action it cannot complete.
    if (token !== null && epoch !== null) {
      payload.requestActionToken = token;
      payload.expectedEpoch = epoch;
    }
    const actionUrl = boundedSingleLine(row.actionUrl, ACTION_URL_MAX);
    if (actionUrl !== null) payload.actionUrl = actionUrl;
  }
  return JSON.stringify(payload);
}

export interface WebPushDrainResult {
  configured: boolean;
  sent: number;
  pruned: number;
  failed: number;
}

/**
 * One bounded drain. A wake is marked notified once every endpoint for it has
 * been attempted, so a dead browser cannot block the wake forever and a
 * network failure is retried only on the next scheduled run (a repeated wake is
 * safe: the service worker collapses it by tag).
 */
export async function drainWebWakes(
  admin: WebPushAdmin,
  config: WebPushConfig | null,
  limit: number = 50,
  requestTokens?: Map<string, string>,
): Promise<WebPushDrainResult> {
  if (!config) return { configured: false, sent: 0, pruned: 0, failed: 0 };
  const sender = await loadSender();
  if (!sender) return { configured: false, sent: 0, pruned: 0, failed: 0 };
  sender.setVapidDetails(config.subject, config.publicKey, config.privateKey);

  const { data, error } = await admin.rpc("norfold_web_push_wakes", { p_limit: limit });
  if (error || !Array.isArray(data)) {
    throw new Error("Web push wakes unavailable");
  }
  const rows = data as WebPushRow[];
  const perWake = new Map<string, { sent: number; failed: number }>();
  let sent = 0;
  let pruned = 0;
  let failed = 0;

  for (const row of rows) {
    const tally = perWake.get(row.wake_id) ?? { sent: 0, failed: 0 };
    // A request reuses the token the FCM lane minted for the same wake in this
    // run, if it did; a missing token leaves a plain, still-delivered request.
    const payloadRow: WebPushPayloadRow = row.kind === "CHAT_REQUEST"
      ? {
        ...row,
        requestActionToken: row.requestActionToken ?? requestTokens?.get(row.wake_id) ?? null,
        actionUrl: config.actionUrl ?? null,
      }
      : row;
    try {
      await sender.sendNotification(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
        buildWebPushPayload(payloadRow),
        { TTL: 86_400 },
      );
      tally.sent += 1;
      sent += 1;
    } catch (cause) {
      const status = (cause as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        // The browser is permanently gone; drop the endpoint.
        const removal = await admin.rpc("norfold_prune_web_push_subscription", { p_endpoint: row.endpoint });
        if (!removal.error) pruned += 1;
      } else {
        tally.failed += 1;
        failed += 1;
      }
    }
    perWake.set(row.wake_id, tally);
  }

  for (const [wakeId, tally] of perWake) {
    // Mark a wake handled only when at least one endpoint accepted it or every
    // failure was a dead browser; a transient failure leaves it for the next run.
    if (tally.sent + 0 === 0 && tally.failed > 0) continue;
    const finished = await admin.rpc("norfold_finish_web_push_wake", { p_wake_id: wakeId });
    if (finished.error) console.error("web-push: could not mark wake delivered.");
  }

  return { configured: true, sent, pruned, failed };
}
